// Measures time to first content token and total time for candidate models.
// Usage: node --env-file=.env scripts/bench-models.mjs [runs=3] [filter]
// Prints one line per call, then medians per model. Counts errors and empty outputs.
const RUNS = Number(process.argv[2] ?? 3)
const FILTER = process.argv[3]

const SYSTEM = `あなたは翻訳者です。入力が日本語なら英語へ、それ以外なら日本語へ訳します。
出力の形式:
1行目から訳文だけを書く。
空行のあと、訳し方の解説を日本語の箇条書きで2〜4項目。各項目は1行で「- 」で始める。
前置きや締めの言葉は書かない。`

const INPUTS = [
  'The committee postponed its decision until the audit is complete, citing concerns about incomplete documentation.',
  '来週の定例は祝日と重なるため、木曜の午後に振り替えます。議題があれば前日までに共有してください。',
  'We shipped the fix on Friday, but a handful of users are still seeing stale data because of an aggressive cache on the CDN. If you squint at the latency graph, you can see the exact moment the new region came online.',
]

const GROQ = {
  url: 'https://api.groq.com/openai/v1/chat/completions',
  key: process.env.GROQ_API_KEY,
  gapMs: 2500,
}
const OPENAI = {
  url: 'https://api.openai.com/v1/chat/completions',
  key: process.env.OPENAI_API_KEY,
  gapMs: 300,
}

const MODELS = [
  {
    id: 'groq:openai/gpt-oss-20b',
    p: GROQ,
    model: 'openai/gpt-oss-20b',
    extra: { reasoning_effort: 'low', include_reasoning: false },
  },
  {
    id: 'groq:openai/gpt-oss-120b',
    p: GROQ,
    model: 'openai/gpt-oss-120b',
    extra: { reasoning_effort: 'low', include_reasoning: false },
  },
  {
    id: 'groq:qwen/qwen3.8-27b',
    p: GROQ,
    model: 'qwen/qwen3.8-27b',
    extra: { reasoning_effort: 'none' },
  },
  { id: 'openai:gpt-4.1-mini', p: OPENAI, model: 'gpt-4.1-mini', extra: {} },
  { id: 'openai:gpt-4o-mini', p: OPENAI, model: 'gpt-4o-mini', extra: {} },
  {
    id: 'openai:gpt-5.4-nano',
    p: OPENAI,
    model: 'gpt-5.4-nano',
    extra: { reasoning_effort: 'none' },
  },
  {
    id: 'openai:gpt-5.4-mini',
    p: OPENAI,
    model: 'gpt-5.4-mini',
    extra: { reasoning_effort: 'none' },
  },
  { id: 'openai:gpt-6-luna', p: OPENAI, model: 'gpt-6-luna', extra: { reasoning_effort: 'none' } },
].filter((m) => !FILTER || m.id.includes(FILTER))

async function call(m, input) {
  const t0 = performance.now()
  const res = await fetch(m.p.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${m.p.key}` },
    body: JSON.stringify({
      model: m.model,
      stream: true,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: input },
      ],
      ...m.extra,
    }),
  })
  if (!res.ok) return { error: `${res.status} ${(await res.text()).slice(0, 200)}` }
  const tHeaders = performance.now() - t0
  let ttft = null
  let text = ''
  let buf = ''
  const dec = new TextDecoder()
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      const delta = JSON.parse(data).choices?.[0]?.delta?.content
      if (delta) {
        if (ttft === null) ttft = performance.now() - t0
        text += delta
      }
    }
  }
  return { tHeaders, ttft, total: performance.now() - t0, chars: text.length, text }
}

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rows = Object.fromEntries(MODELS.map((m) => [m.id, []]))
const errors = Object.fromEntries(MODELS.map((m) => [m.id, 0]))
const samples = {}

for (let run = 0; run < RUNS; run++) {
  for (let i = 0; i < INPUTS.length; i++) {
    for (const m of MODELS) {
      const r = await call(m, INPUTS[i]).catch((e) => ({ error: String(e) }))
      if (r.error || !r.chars) {
        errors[m.id]++
        console.log(`${m.id}\tinput${i}\tERROR\t${r.error ?? 'empty output'}`)
      } else {
        rows[m.id].push(r)
        samples[`${m.id}#${i}`] = r.text
        console.log(
          `${m.id}\tinput${i}\tttft=${r.ttft.toFixed(0)}\ttotal=${r.total.toFixed(0)}\tchars=${r.chars}`,
        )
      }
      await sleep(m.p.gapMs)
    }
  }
}

console.log('\nmodel\tok\terrors\tttft_med\tttft_range\ttotal_med\ttotal_range\tchars_per_s_med')
for (const m of MODELS) {
  const r = rows[m.id]
  if (!r.length) {
    console.log(`${m.id}\t0\t${errors[m.id]}`)
    continue
  }
  const ttft = r.map((x) => x.ttft),
    total = r.map((x) => x.total)
  const cps = r.map((x) => (x.chars / Math.max(1, x.total - x.ttft)) * 1000)
  console.log(
    `${m.id}\t${r.length}\t${errors[m.id]}\t${median(ttft).toFixed(0)}\t${Math.min(...ttft).toFixed(0)}-${Math.max(...ttft).toFixed(0)}\t${median(total).toFixed(0)}\t${Math.min(...total).toFixed(0)}-${Math.max(...total).toFixed(0)}\t${median(cps).toFixed(0)}`,
  )
}
if (process.env.SHOW) for (const [k, v] of Object.entries(samples)) console.log(`\n--- ${k}\n${v}`)
