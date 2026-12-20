/**
 * ScoreFree Gemini PDF question extractor.
 * Keep GEMINI_API_KEY in Cloudflare Worker Secrets, never in this file.
 */
const MODEL = "gemini-3.8-flash";
const ALLOWED_ORIGINS = ["https://letscrackitt.github.io"];

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "Origin not allowed." }, 403, cors);
    if (request.method !== "POST") return json({ error: "Use POST." }, 405, cors);
    if (!env.GEMINI_API_KEY) return json({ error: "Gemini API key is not configured on the Worker." }, 500, cors);

    try {
      const body = await request.json();
      if (!Array.isArray(body.pages) || body.pages.length < 1 || body.pages.length > 6) {
        return json({ error: "Send between 1 and 6 PDF pages per batch." }, 400, cors);
      }

      const prompt = [
        "You are an expert exam-paper digitisation engine for Indian banking exams (IBPS/SBI/RRB).",
        "PRIMARY TASK: Extract questions as clean, editable text from the supplied PDF PAGE EXTRACTED TEXT. This text is the primary source. Use an attached page image only to recover missing text or understand a chart, graph, table, diagram or visual puzzle. Never return a screenshot or whole-page image as a substitute for question text.",
        "Separate every individual question from shared set directions. question_text must contain ONLY the individual question being asked. Put shared instructions, puzzle clues and caselet context in set_directions. Put every option in its own options entry. Preserve original wording and order. Never combine question text with options or shared directions.",
        "Do not invent, solve, paraphrase, or omit printed questions. If extracted text is fragmented, use the page image to reconstruct it. If a page has no questions, do not fabricate one.",
        "A directions/comprehension block may introduce a set of several questions. Attach the complete shared directions to EVERY question in that set. Preserve the original order.",
        "DI: put the actual question in question_text and shared caselet instructions in set_directions. List exact PDF page numbers containing the shared chart/table/graph in set_pages. The client shows those visual references separately; do not put whole-page contents into question_text.",
        "REASONING: include all common puzzle premises, conditions and clues in set_directions for every question in that puzzle. Do not treat clue statements as individual questions. List pages containing a puzzle diagram in set_pages only when a visual is genuinely needed.",
        "QUANT: preserve mathematical notation, fractions, roots, percentages, equations and units. GA/English: keep each question and its options distinct. For bilingual pages, prefer the clearest English text and do not duplicate Hindi/English as separate questions.",
        "Options must be separate and in original order. Extract an answer only if an explicit answer key/solution is visible; otherwise use null. Do not solve questions.",
        "Pages are labelled with their original PDF page numbers. Use those exact numbers in source_page and set_pages.",
        "Previous batch context (may be empty): " + (body.previousContext || "none"),
        "Return valid JSON only with this shape: {questions:[{source_page:number,question_text:string,options:[{label:string,text:string}],set_id:string|null,set_directions:string|null,set_pages:[number],question_type:string,answer:string|null,explanation:string|null}],continuation_context:string}. question_text must be only the individual ask, never a whole page, directions block, or screenshot description. set_pages must contain only pages with shared visuals needed to answer the set. If a page has no questions, preserve useful shared directions in continuation_context. If uncertain, do not hallucinate."
      ].join("\n");

      const parts = [{ text: prompt }];
      let validPages = 0;
      for (const page of body.pages) {
        const pageNumber = Number(page.page);
        if (!Number.isFinite(pageNumber) || pageNumber < 1) continue;
        validPages++;
        const extractedText = typeof page.text === "string" ? page.text.slice(0, 30000) : "";
        parts.push({
          text: "PDF PAGE " + pageNumber + " — EXTRACTED TEXT (PRIMARY SOURCE):\n" +
            (extractedText.trim() || "[No selectable text on this page; use the attached image if present.]")
        });

        if (typeof page.data === "string" && page.data.startsWith("data:image/")) {
          const match = page.data.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (match) {
            parts.push({
              text: "VISUAL REFERENCE FOR PDF PAGE " + pageNumber +
                ". Use this image only to read diagrams, charts, tables, or text missing from extraction. Do not reproduce the whole page as a question."
            });
            parts.push({ inline_data: { mime_type: match[1], data: match[2] } });
          }
        }
      }

      if (validPages < 1) return json({ error: "No valid PDF pages received." }, 400, cors);

      const response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" + MODEL +
        ":generateContent?key=" + encodeURIComponent(env.GEMINI_API_KEY),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json",
              maxOutputTokens: 12000
            }
          })
        }
      );

      const result = await response.json();
      if (!response.ok) {
        const msg = result?.error?.message || "Gemini API request failed.";
        const safeStatus = response.status >= 400 && response.status <= 599 ? response.status : 502;
        return json({ error: msg, upstream_status: response.status }, safeStatus, cors);
      }

      const raw = result?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
      if (!raw) return json({ error: "Gemini returned an empty response. Try a smaller batch." }, 502, cors);

      let parsed;
      try {
        parsed = JSON.parse(raw.replace(/^\uFEFF/, "").trim());
      } catch {
        return json({ error: "Gemini response was not valid JSON. Please retry this batch." }, 502, cors);
      }
      return json(parsed, 200, cors);
    } catch (error) {
      return json({ error: error?.message || "Unexpected Worker error." }, 500, cors);
    }
  }
};

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}
