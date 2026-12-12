const assert = require('node:assert/strict')
const { existsSync, readFileSync, readdirSync } = require('node:fs')
const { get: httpGet } = require('node:http')
const { join } = require('node:path')
const { safeStorage, session, shell } = require('electron')
const { exportJWK, generateKeyPair, SignJWT } = require('jose')

const issuer = 'https://auth.openai.com'
const api = 'https://api.openai.com/v1'
const client = 'oaiapp_test'
const usage = 'https://chatgpt.com/settings/usage'

function sendCallback(target) {
  assert.equal(target.hostname, '127.0.0.1')
  assert.equal(target.pathname, '/auth/callback')
  return new Promise((resolve, reject) => {
    httpGet(target, (response) => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    }).on('error', reject)
  })
}

module.exports = async function checkChatGPT({ evaluate, waitUntil, profile, quick, win }) {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }
  const { defaultSession } = session
  const originalFetch = defaultSession.fetch
  const originalOpen = shell.openExternal
  const originalEncrypt = safeStorage.encryptStringAsync
  const originalDecrypt = safeStorage.decryptStringAsync
  const get = () => evaluate('window.yakusu.getApp()')
  const visible = (selector) =>
    waitUntil(() => evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')'))
  const click = async (selector) => {
    await visible(selector)
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').click(); true')
  }
  const clicked = (label) =>
    evaluate(
      '[...document.querySelectorAll("button")].find(button => button.innerText === ' +
        JSON.stringify(label) +
        ').click();true',
    )
  const open = () => click('button[aria-label="設定"]')
  const close = () => click('button[aria-label="設定を閉じる"]')
  const save = () => click('.settings-footer .primary-button:not(:disabled)')
  const plan = () => click('input[value="chatgpt"]')
  const signIn = () => click('[data-oai-siwc-button]')
  const external = []
  const submissions = []
  const other = []
  let authorization
  let issuedClient = client
  let revoke
  let grant = false
  let limit = false
  let pending
  let useKeys = false

  safeStorage.encryptStringAsync = async (text) => Buffer.from(text).reverse()
  safeStorage.decryptStringAsync = async (cipher) => ({
    result: Buffer.from(cipher).reverse().toString(),
    shouldReEncrypt: false,
  })
  shell.openExternal = async (url) => {
    const opened = new URL(url)
    if (opened.origin === issuer && opened.pathname === '/api/accounts/authorize') {
      authorization = opened.searchParams
    } else external.push(url)
  }
  const completeSignIn = async () => {
    await waitUntil(() => authorization)
    const target = new URL(authorization.get('redirect_uri'))
    target.search = new URLSearchParams({
      state: authorization.get('state'),
      code: 'local-code',
      client_id: issuedClient,
    })
    assert.equal(await sendCallback(target), 200)
  }
  defaultSession.fetch = async (url, init) => {
    if (url === issuer + '/.well-known/openid-configuration')
      return Response.json({
        issuer,
        jwks_uri: issuer + '/.well-known/jwks.json',
        revocation_endpoint: issuer + '/api/accounts/oauth/revoke',
      })
    if (url === issuer + '/.well-known/jwks.json') return Response.json({ keys: [jwk] })
    if (url === issuer + '/api/accounts/oauth/revoke') {
      revoke = Object.fromEntries(new URLSearchParams(init.body))
      return new Response(null)
    }
    if (url === issuer + '/api/accounts/oauth/token') {
      const id = await new SignJWT({ nonce: authorization.get('nonce'), email: 'test@example.org' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setSubject('smoke-user')
        .setIssuer(issuer)
        .setAudience(issuedClient)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey)
      return Response.json({
        token_type: 'Bearer',
        expires_in: 3600,
        access_token: issuedClient === client ? 'smoke-access' : 'second-access',
        refresh_token: issuedClient === client ? 'smoke-refresh' : 'second-refresh',
        scope: grant ? authorization.get('scope') : 'openid profile email',
        id_token: id,
      })
    }
    if (url === api + '/models' && grant) {
      if (init.headers.Authorization === 'Bearer second-access')
        return Response.json({
          models: [{ slug: 'second', visibility: 'list', display_name: 'Second' }],
        })
      assert.equal(init.headers.Authorization, 'Bearer smoke-access')
      return Response.json({
        models: [
          { slug: 'first', visibility: 'list', display_name: 'First' },
          { slug: 'gpt-6-luna', visibility: 'list', display_name: 'Luna' },
        ],
      })
    }
    if (url === api + '/responses' && grant) {
      const body = JSON.parse(init.body)
      submissions.push({ auth: init.headers.Authorization, body })
      if (limit)
        return Response.json(
          {
            error: {
              code: 'subscription_sharing_usage_limit_exceeded',
              message: 'private-message',
            },
          },
          { status: 429, headers: { 'x-request-id': 'req_12345678' } },
        )
      if (body.input[0].content === '[s1] Pending') {
        pending = init.signal
        return new Promise((_, reject) =>
          pending.addEventListener('abort', () => reject(pending.reason), { once: true }),
        )
      }
      const delta = body.input[0].content.startsWith('[s1]') ? '[s1] プランの訳' : '修正した訳'
      const event = (type, rest = {}) => 'data: ' + JSON.stringify({ type, ...rest }) + '\n\n'
      return new Response(
        event('response.output_text.delta', { delta }) +
          event('response.completed', { response: { status: 'completed' } }),
      )
    }
    if (useKeys && url.endsWith('/chat/completions')) return originalFetch(url, init)
    other.push(url)
    return new Response(null, { status: 500 })
  }
  try {
    const keys = (await get()).keys
    await open()
    await plan()
    await signIn()
    await waitUntil(() => authorization)
    await clicked('キャンセル')
    await visible('[data-oai-siwc-button]')
    authorization = null
    await signIn()
    await completeSignIn()
    await waitUntil(async () => (await get()).chatgptAccounts[0]?.status === 'consent')
    await visible('[data-oai-siwc-button]')
    assert.equal(await evaluate('!!document.activeElement.closest(".canvas")'), false)
    const accountId = (await get()).chatgptAccounts[0].id
    const method = { kind: 'chatgpt', accountId, model: 'first' }
    await assert.rejects(
      evaluate(
        `window.yakusu.saveSettings({settings:{translation:${JSON.stringify(method)}},keys:{}})`,
      ),
    )
    assert.equal((await evaluate(`window.yakusu.chatGPTModels("${accountId}")`)).ok, false)
    assert.equal((await get()).settings.translation.kind, 'api')
    assert.equal(await evaluate('document.querySelector(".settings-footer button").disabled'), true)
    authorization = null
    grant = true
    await signIn()
    await completeSignIn()
    assert.equal(authorization.get('client_id'), client)
    await click('.plan-intro .primary-button')
    await visible('.plan-settings select option[value="first"]')
    await waitUntil(() =>
      evaluate(
        'document.querySelector(".plan-settings select:last-of-type option[value=first]")?.parentElement.value === "gpt-6-luna"',
      ),
    )
    await evaluate(`{
      const picker = document.querySelector(".plan-settings option[value=first]").parentElement
      picker.value = "first"
      picker.dispatchEvent(new Event("change", {bubbles:true}))
      true
    }`)
    await save()
    await waitUntil(async () => (await get()).settings.translation.model === 'first')
    await close()
    await visible('.plan-usage')
    await evaluate('window.yakusu.startTranslation("Plan text")')
    await waitUntil(async () => (await get()).translation.columns?.target === 'プランの訳')
    const snapshot = await get()
    assert.deepEqual(snapshot.keys, keys)
    assert.equal(submissions[0].auth, 'Bearer smoke-access')
    assert.equal(submissions[0].body.model, 'first')
    assert.equal(submissions[0].body.store, false)
    assert.equal(submissions[0].body.stream, true)
    await evaluate(
      'window.yakusu.translateSentence(' +
        JSON.stringify({
          generation: snapshot.translation.generation,
          sentenceId: 's1',
          side: 'source',
          text: 'Updated',
        }) +
        ')',
    )
    assert.equal((await get()).translation.columns.target, '修正した訳')
    assert.match(submissions[1].body.input[0].content, /Translate:\nUpdated/)
    await waitUntil(() =>
      evaluate('document.querySelector(".pair-cell.source .sentence")?.textContent === "Updated"'),
    )
    await evaluate(`{
      const range = document.createRange()
      range.selectNodeContents(document.querySelector(".pair-cell.source .sentence"))
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
      true
    }`)
    const isFocused = win.isFocused
    try {
      win.isFocused = () => true
      quick()
    } finally {
      win.isFocused = isFocused
    }
    await waitUntil(
      async () => submissions.length === 3 && (await get()).translation.kind === 'done',
    )
    assert.equal(submissions[2].body.input[0].content, '[s1] Updated')
    limit = true
    await evaluate('window.yakusu.startTranslation("Limit")')
    await click('.error-card .error-action-btn')
    await waitUntil(() => external.includes(usage))
    assert.equal((await get()).translation.action, 'usage')
    assert.equal(submissions.length, 4)
    const appLog = join(profile, 'app.log')
    await waitUntil(() => {
      if (!existsSync(appLog)) return false
      const log = readFileSync(appLog, 'utf8')
      return (
        log.includes('translation-limit') &&
        (process.env.YAKUSU_TRACE !== '1' || log.includes('req_12345678'))
      )
    })
    const logs = readdirSync(profile).filter((name) => /\.(jsonl?|log)$/.test(name))
    const records = logs.map((name) => readFileSync(join(profile, name), 'utf8')).join('')
    assert.equal(records.includes('req_12345678'), process.env.YAKUSU_TRACE === '1')
    assert.doesNotMatch(
      JSON.stringify(snapshot) + records,
      /smoke-access|smoke-refresh|smoke-user|local-code|oaiapp_test/,
    )
    assert.doesNotMatch(records, /Plan text|プランの訳|test@example.org|private-message/)
    await open()
    await visible('.plan-actions')
    const encrypt = safeStorage.encryptStringAsync
    safeStorage.encryptStringAsync = async () => {
      throw new Error('locked')
    }
    await clicked('サインアウト')
    await waitUntil(async () => (await get()).chatgptAccounts[0]?.status === 'signOutFailed')
    await waitUntil(() => evaluate('document.body.innerText.includes("サインアウトを再試行")'))
    safeStorage.encryptStringAsync = encrypt
    await clicked('サインアウトを再試行')
    await waitUntil(
      async () => (await get()).chatgptAccounts[0]?.status === 'signedOut' && !!revoke,
    )
    assert.deepEqual(revoke, {
      token: 'smoke-refresh',
      client_id: client,
      token_type_hint: 'refresh_token',
    })
    await close()
    await evaluate('window.yakusu.startTranslation("After sign-out")')
    await waitUntil(async () => (await get()).translation.action === 'settings')
    assert.equal((await get()).settings.translation.kind, 'chatgpt')
    assert.equal(submissions.length, 4)
    assert.equal(await evaluate('!!document.querySelector(".plan-usage")'), false)
    assert.deepEqual(other, [])
    authorization = null
    limit = false
    await signIn()
    await completeSignIn()
    assert.equal(authorization.get('client_id'), client)
    assert.equal(authorization.has('id_token_hint'), false)
    await visible('.plan-settings select option[value="first"]')
    assert.equal(await evaluate('!!document.querySelector(".plan-intro")'), false)
    await close()
    await clicked('もう一度')
    await waitUntil(async () => (await get()).translation.kind === 'done')
    assert.equal(submissions.at(-1).body.input[0].content, '[s1] After sign-out')
    await open()
    await visible('.plan-settings option[value=first]')
    await evaluate(`{
      const accounts = document.querySelector(".plan-settings select")
      accounts.value = ""
      accounts.dispatchEvent(new Event("change", { bubbles: true }))
      true
    }`)
    authorization = null
    issuedClient = 'oaiapp_second'
    await signIn()
    await completeSignIn()
    assert.equal(authorization.get('client_id'), 'dynamic_agent_client')
    await visible('.plan-settings option[value=second]')
    assert.equal(
      await evaluate('!!document.querySelector(".plan-settings option[value=first]")'),
      false,
    )
    const beforeSwitch = await get()
    assert.equal(beforeSwitch.settings.translation.accountId, accountId)
    assert.deepEqual(
      beforeSwitch.chatgptAccounts.map(({ label }) => label),
      ['test@example.org', 'test@example.org (2)'],
    )
    await save()
    await waitUntil(
      async () =>
        (await get()).settings.translation.accountId === beforeSwitch.chatgptAccounts[1].id,
    )
    await close()
    await evaluate('window.yakusu.startTranslation("Other registration")')
    await waitUntil(async () => (await get()).translation.kind === 'done')
    assert.equal(submissions.at(-1).auth, 'Bearer second-access')
    assert.equal(submissions.at(-1).body.model, 'second')
    if (!keys.openai && !keys.groq) {
      assert.deepEqual(other, [])
      return
    }
    await evaluate('window.yakusu.startTranslation("Pending")')
    await waitUntil(() => pending)
    await open()
    await click('input[value="api"]')
    await save()
    await waitUntil(async () => (await get()).settings.translation.kind === 'api')
    assert.equal(pending.aborted, true)
    assert.equal((await get()).translation.kind, 'aborted')
    await close()
    useKeys = true
    await evaluate('window.yakusu.startTranslation("API text")')
    await waitUntil(async () => (await get()).translation.kind === 'done')
    assert.match((await get()).translation.columns.target, /確認しました/)
    assert.deepEqual(other, [])
    console.log(
      'ChatGPT smoke passed: loopback, consent, model choice, translation, sentence, shortcut, usage limit, sign-out retry, reauthorization, same-email account switch, switch to API keys, no fallback or credential disclosure',
    )
  } finally {
    defaultSession.fetch = originalFetch
    shell.openExternal = originalOpen
    safeStorage.encryptStringAsync = originalEncrypt
    safeStorage.decryptStringAsync = originalDecrypt
  }
}
