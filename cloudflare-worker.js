/**
 * ScoreFree Gemini PDF question extractor
 * Deploy as a Cloudflare Worker. Set GEMINI_API_KEY as a Worker secret.
 */
const MODEL = "gemini-3.8-flash";
const ALLOWED_ORIGINS = ["https://letscrackitt.github.io"];

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : "https://letscrackitt.github.io",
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
      if (!Array.isArray(body.pages) || body.pages.length < 1 || body.pages.length > 4) {
        return json({ error: "Send between 1 and 4 rendered PDF pages per batch." }, 400, cors);
      }
      const parts = [{
        text: [
          "You are an expert exam-paper digitisation engine for Indian banking exams (IBPS/SBI/RRB).",
          "Read the attached page images carefully. Extract ONLY questions actually printed in the PDF. Never invent missing words, choices, answers, diagrams or questions.",
          "CRITICAL GROUPING: A directions/comprehension block may introduce a set of 2-5 or more questions. Attach the complete shared directions to EVERY question in that set. A question must contain only the individual ask, not repeat the whole directions. Preserve the original order.",
          "DI: preserve chart/table/graph/caselet as a visual reference by listing every page number needed in set_pages. Do not try to convert chart data into prose if the original visual is clearer.",
          "REASONING: include all puzzle premises, conditions and clues in set_directions for each question in that puzzle. Do not mistake a clue line for a separate question.",
          "QUANT: preserve mathematical notation, fractions, roots, percentages, equations and units exactly as visible. GA/English: keep each question and its options distinct. For bilingual pages, prefer the clearest English text and do not duplicate Hindi/English as separate questions.",
          "Options must be separate and in original order. Extract answer only if an explicit answer key/solution is visible on these pages; otherwise use null. Do not solve questions.",
          "Pages are labelled with their original PDF page numbers. Use those exact numbers in source_page and set_pages.",
          "Previous batch context (may be empty): " + (body.previousContext || "none"),
          "Return valid JSON only with this shape: {questions:[{source_page:number,question_text:string,options:[{label:string,text:string}],set_id:string|null,set_directions:string|null,set_pages:[number],question_type:string,answer:string|null,explanation:string|null}],continuation_context:string}. If a page has no questions, return no question for it but preserve set directions in continuation_context. If uncertain, do not hallucinate."
        ].join("\n")
      }];
      for (const page of body.pages) {
        if (typeof page.data !== "string" || !page.data.startsWith("data:image/")) continue;
        const match = page.data.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!match) continue;
        parts.push({ text: "Original PDF page " + Number(page.page) + ":" });
        parts.push({ inline_data: { mime_type: match[1], data: match[2] } });
      }
      if (parts.length < 3) return json({ error: "No valid page images received." }, 400, cors);

      const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent?key=" + encodeURIComponent(env.GEMINI_API_KEY), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: { temperature: 0.1, responseMimeType: "application/json", maxOutputTokens: 12000 }
        })
      });
      const result = await response.json();
      if (!response.ok) {
        const msg = result?.error?.message || "Gemini API request failed.";
        return json({ error: msg, upstream_status: response.status }, response.status === 429 ? 429 : 502, cors);
      }
      const raw = result?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
      if (!raw) return json({ error: "Gemini returned an empty response. Try a smaller batch." }, 502, cors);
      let parsed;
      try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "").trim()); }
      catch { return json({ error: "Gemini response was not valid JSON. Please retry this batch." }, 502, cors); }
      return json(parsed, 200, cors);
    } catch (error) {
      return json({ error: error?.message || "Unexpected Worker error." }, 500, cors);
    }
  }
};
function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
