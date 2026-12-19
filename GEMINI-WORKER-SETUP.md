# ScoreFree Gemini PDF Worker

## 1. Create the Worker
1. Open https://dash.cloudflare.com/ and choose **Workers & Pages**.
2. Create a Worker named `scorefree-gemini`.
3. Replace its starter code with the contents of `cloudflare-worker.js`.
4. Deploy.

## 2. Add the API key privately
Worker > Settings > Variables and Secrets > Add > Secret:
- Name: `GEMINI_API_KEY`
- Value: your Google AI Studio API key
Save and redeploy. Never put the key in GitHub or the browser.

## 3. Connect ScoreFree
Copy the Worker URL (for example `https://scorefree-gemini.<your-subdomain>.workers.dev`) and set it as `GEMINI_WORKER_URL` in `pdf-test.js`.

## Notes
- The browser renders up to four PDF pages per request; the Worker forwards page images to Gemini.
- PDF pages are not stored by this Worker. Requests are stateless.
- Usage is subject to the model and Google AI Studio API quotas/pricing. Check your Google AI Studio usage page.
