import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'
import type { Plugin } from 'vite'
import { handleGemini, handleOpenAi, handleStatus } from './api/_lib/aiProxy.js'
import type { ProxyEnv } from './api/_lib/aiProxy.js'

/**
 * Serves the same /api routes as the Vercel Functions during `vite dev`, using the same
 * proxy code, so local development matches production. Keys come from .env.local
 * (GEMINI_API_KEY, OPENAI_API_KEY) and stay server-side.
 */
function aiProxyDevServer(env: ProxyEnv): Plugin {
  return {
    name: 'gitometer-ai-proxy-dev',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = (req.url || '').split('?')[0]
        if (path !== '/api/ai-status' && path !== '/api/gemini' && path !== '/api/openai') return next()
        try {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk as Buffer)
          const headers = new Headers()
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === 'string') headers.set(k, v)
            else if (Array.isArray(v)) headers.set(k, v.join(', '))
          }
          const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
          const request = new Request(`http://${req.headers.host}${req.url}`, {
            method: req.method,
            headers,
            body: hasBody ? Buffer.concat(chunks) : undefined,
          })
          const response =
            path === '/api/ai-status'
              ? handleStatus(env)
              : path === '/api/gemini'
                ? await handleGemini(request, env)
                : await handleOpenAi(request, env)
          res.statusCode = response.status
          response.headers.forEach((value, key) => res.setHeader(key, value))
          res.end(Buffer.from(await response.arrayBuffer()))
        } catch (err) {
          res.statusCode = 502
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: (err as Error).message }))
        }
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Load ALL vars from .env files for the dev proxy only (no VITE_ prefix => never exposed to the client).
  const env = loadEnv(mode, process.cwd(), '')
  return {
    plugins: [
      react(),
      tailwindcss(),
      aiProxyDevServer({
        GEMINI_API_KEY: env.GEMINI_API_KEY,
        OPENAI_API_KEY: env.OPENAI_API_KEY,
        ALLOWED_ORIGINS: env.ALLOWED_ORIGINS,
      }),
    ],
  }
})
