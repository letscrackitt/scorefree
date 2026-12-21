/**
 * ScoreFree PDF question extractor using Cloudflare Workers AI.
 * Requires a Workers AI binding named AI. No external API key is used.
 */
const TEXT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const ALLOWED_ORIGINS = ["https://letscrackitt.github.io"];

const EXTRACTION_RULES = [
  "You are an expert exam-paper digitisation engine for Indian banking exams (IBPS/SBI/RRB).",
  "Extract actual individual questions as editable text. Never return a screenshot or whole-page image as a substitute for question text.",
  "Separate each individual question from shared set directions. question_text contains ONLY the individual question. Put shared instructions, puzzle clues and caselet context in set_directions. Put every option in its own options entry.",
  "Preserve original wording, mathematical notation, fractions, roots, percentages, equations, units, option labels and original order. Do not invent, solve, paraphrase or omit printed questions.",
  "A directions block may introduce several questions. Attach the complete shared directions to EVERY question in that set. Do not treat puzzle clues as separate questions.",
  "For DI, preserve the actual question separately and attach caselet instructions in set_directions. Include the original PDF page numbers containing shared charts/tables/graphs in set_pages.",
  "For reasoning puzzles, attach all common premises and clues to every question in that set. Keep any required diagram associated with the set.",
  "For bilingual pages, prefer the clearest English version and do not duplicate Hindi/English as separate questions.",
  "Options must be separate and in original order. Only provide an answer if an explicit answer key is visible; otherwise null. Do not solve questions.",
  "Return valid JSON only, with this shape: {questions:[{source_page:number,question_text:string,options:[{label:string,text:string}],set_id:string|null,set_directions:string|null,set_pages:number[],question_type:string,answer:string|null,explanation:string|null}],continuation_context:string}.",
  "question_text must contain only the individual ask, never a directions block or screenshot description. set_pages must contain only pages with shared visuals needed to answer the set. If uncertain, do not hallucinate."
].join("\n");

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
    if (!env.AI || typeof env.AI.run !== "function") {
      return json({ error: "Cloudflare Workers AI binding is missing. Add a Workers AI binding named AI." }, 500, cors);
    }

    try {
      const body = await request.json();
      if (!Array.isArray(body.pages) || body.pages.length < 1 || body.pages.length > 6) {
        return json({ error: "Send between 1 and 6 PDF pages per batch." }, 400, cors);
      }

      const pages = body.pages
        .map(p => ({
          page: Number(p.page),
          text: typeof p.text === "string" ? p.text.slice(0, 24000) : "",
          data: typeof p.data === "string" && p.data.startsWith("data:image/") ? p.data : ""
        }))
        .filter(p => Number.isFinite(p.page) && p.page >= 1);

      if (!pages.length) return json({ error: "No valid PDF pages received." }, 400, cors);

      const previousContext = String(body.previousContext || "").slice(0, 5000);
      const questions = [];
      const textPages = pages.filter(p => !p.data.trim());
      const visualPages = pages.filter(p => p.data.trim());

      // Text-only pages are processed together to preserve continuity while avoiding image-model usage.
      if (textPages.length) {
        const pageText = textPages.map(p =>
          "PDF PAGE " + p.page + " — EXTRACTED TEXT:\n" +
          (p.text.trim() || "[No selectable text]")
        ).join("\n\n");
        const prompt = EXTRACTION_RULES +
          "\nPrevious batch context (may be empty):\n" + (previousContext || "none") +
          "\nExtract questions from these pages in their original order:\n" + pageText;
        const result = await env.AI.run(TEXT_MODEL, {
          prompt,
          temperature: 0.1,
          max_tokens: 7000,
          response_format: { type: "json_object" }
        });
        const parsed = await parseModelJson(result, env);
        const textQuestions = await normalizeQuestionPayload(parsed, pageText, env);
        if (!textQuestions) {
          const keys = parsed && typeof parsed === "object" ? Object.keys(parsed).join(", ") : typeof parsed;
          return json({ error: "Cloudflare AI response did not contain a questions array. Returned fields: " + keys + ". Please retry with a smaller PDF section." }, 502, cors);
        }
        questions.push(...textQuestions);
      }

      // Vision model is used only for pages that actually need a chart, diagram, scan or visual reference.
      for (const page of visualPages) {
        const match = page.data.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
        if (!match) continue;
        const prompt = EXTRACTION_RULES +
          "\nPrevious batch context (may be empty):\n" + (previousContext || "none") +
          "\nExtract every question on PDF PAGE " + page.page +
          ". Use the page image to read scans, charts, tables, diagrams and missing text. " +
          "The extracted selectable text, if present, is:\n" + (page.text || "[No selectable text; read the image.]");
        let result;
        try {
          result = await env.AI.run(VISION_MODEL, {
            prompt,
            image: page.data,
            temperature: 0.1,
            max_tokens: 5000
          });
        } catch (visionError) {
          const message = String(visionError?.message || visionError);
          if (/agreement|license|acceptable use|5016/i.test(message)) {
            // Cloudflare requires a one-time model licence acknowledgement before first use.
            await env.AI.run(VISION_MODEL, { prompt: "agree" });
            result = await env.AI.run(VISION_MODEL, {
              prompt,
              image: page.data,
              temperature: 0.1,
              max_tokens: 5000
            });
          } else {
            throw visionError;
          }
        }
        const parsed = await parseModelJson(result, env);
        const visualQuestions = await normalizeQuestionPayload(parsed, prompt, env);
        if (visualQuestions) questions.push(...visualQuestions);
      }

      questions.sort((a, b) => (Number(a.source_page) || 0) - (Number(b.source_page) || 0));
      return json({ questions, continuation_context: "" }, 200, cors);
    } catch (error) {
      const message = String(error?.message || error || "Unexpected Workers AI error.");
      const status = /daily free allocation|10,000 neurons|quota/i.test(message) ? 429 : 502;
      return json({
        error: status === 429
          ? "Cloudflare Workers AI free daily allowance has been used up. It resets daily; no payment is required to retry after reset."
          : "Cloudflare Workers AI could not process this batch: " + message
      }, status, cors);
    }
  }
};


async function normalizeQuestionPayload(parsed, sourceText, env) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
  if (parsed && typeof parsed === "object") {
    for (const key of ["data", "output", "result", "response"]) {
      const nested = parsed[key];
      if (Array.isArray(nested)) return nested;
      if (nested && Array.isArray(nested.questions)) return nested.questions;
      if (typeof nested === "string") {
        try {
          const decoded = JSON.parse(nested);
          if (Array.isArray(decoded)) return decoded;
          if (decoded && Array.isArray(decoded.questions)) return decoded.questions;
        } catch (_) {}
      }
    }
  }
  // A valid JSON object can still miss the required wrapper. Ask the model to map
  // its extracted content into the exact contract, without solving or inventing.
  const repairPrompt = "Convert the model output below into the required JSON object with a top-level questions array and continuation_context string. Each question must use source_page, question_text, options (array of label/text objects), set_id, set_directions, set_pages, question_type, answer, explanation. Preserve only question content actually present in the input. Do not invent or solve anything. If no questions are present, return questions as an empty array. Return JSON only. Model output:\\n" +
    JSON.stringify(parsed).slice(0, 18000) + "\\nSource PDF text for reference:\\n" + String(sourceText || "").slice(0, 10000);
  const repaired = await env.AI.run(TEXT_MODEL, {
    prompt: repairPrompt,
    temperature: 0,
    max_tokens: 7000,
    response_format: { type: "json_object" }
  });
  const candidate = typeof repaired === "string" ? repaired : (repaired?.response ?? repaired?.result ?? "");
  if (candidate && typeof candidate === "object") {
    if (Array.isArray(candidate.questions)) return candidate.questions;
    return null;
  }
  const raw = String(candidate).trim();
  const first = raw.indexOf("{"), last = raw.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    const decoded = JSON.parse(raw.slice(first, last + 1));
    return Array.isArray(decoded.questions) ? decoded.questions : null;
  } catch (_) { return null; }
}

async function parseModelJson(result, env) {
  const candidate = typeof result === "string" ? result : (result?.response ?? result?.result ?? "");
  if (candidate && typeof candidate === "object") return candidate;
  let raw = String(candidate).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("AI did not return a JSON object. Please retry with a smaller PDF.");
  raw = raw.slice(first, last + 1);
  try {
    return JSON.parse(raw);
  } catch (originalError) {
    // Ask the text model to repair syntax only; do not change or invent question content.
    const repairPrompt = "Repair the JSON syntax in the input below. Return one valid JSON object only. Preserve every existing value and all question wording exactly. Do not add, remove, summarize, or solve questions. Required top-level shape: {questions:[],continuation_context:\" \"}. Input:\n" + raw.slice(0, 28000);
    const repaired = await env.AI.run(TEXT_MODEL, {
      prompt: repairPrompt,
      temperature: 0,
      max_tokens: 7000,
      response_format: { type: "json_object" }
    });
    const repairedText = typeof repaired === "string" ? repaired : (repaired?.response ?? repaired?.result ?? "");
    if (repairedText && typeof repairedText === "object") return repairedText;
    const repairedRaw = String(repairedText).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const repairedFirst = repairedRaw.indexOf("{");
    const repairedLast = repairedRaw.lastIndexOf("}");
    if (repairedFirst < 0 || repairedLast <= repairedFirst) throw new Error("AI produced malformed JSON and the automatic repair did not return a JSON object.");
    try {
      return JSON.parse(repairedRaw.slice(repairedFirst, repairedLast + 1));
    } catch (repairError) {
      throw new Error("AI produced malformed JSON and automatic repair failed. Try a smaller PDF batch.");
    }
  }
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}
