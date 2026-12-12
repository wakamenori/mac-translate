const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { dialog, safeStorage, session } = require('electron')

module.exports = function prepare(profile) {
  const file = join(profile, 'chatgpt-accounts.json')
  const id = randomUUID()
  const locked = { id: randomUUID(), sealed: Buffer.from('unreadable').toString('base64') }
  const account = {
    id,
    clientId: 'invalid-client',
    subject: 'test-user',
    label: 'work@example.org',
    credentials: {
      idToken: 'retained-id',
      session: {
        accessToken: 'expired',
        expiresAt: 1,
        refreshToken: 'invalid-refresh',
        scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'],
      },
    },
  }
  const encrypt = (text) => Buffer.from(text).reverse()
  const sealed = encrypt(JSON.stringify(account)).toString('base64')
  const hostId = randomUUID()
  writeFileSync(file, JSON.stringify({ version: 1, hostId, accounts: [{ id, sealed }, locked] }))
  writeFileSync(
    join(profile, 'settings.json'),
    JSON.stringify({ translation: { kind: 'chatgpt', accountId: id, model: 'test-model' } }),
  )
  let available = false
  let readable = false
  safeStorage.isAsyncEncryptionAvailable = async () => available
  safeStorage.encryptStringAsync = async (text) => encrypt(text)
  safeStorage.decryptStringAsync = async (cipher) => {
    if (!readable || cipher.toString('base64') !== sealed) throw new Error('locked')
    return { result: Buffer.from(cipher).reverse().toString(), shouldReEncrypt: false }
  }
  return async ({ get, evaluate, waitUntil }) => {
    const issuer = 'https://auth.openai.com'
    const requests = []
    session.defaultSession.fetch = async (url) => {
      requests.push(url)
      if (url === issuer + '/.well-known/openid-configuration')
        return Response.json({
          issuer,
          jwks_uri: issuer + '/keys',
          revocation_endpoint: issuer + '/revoke',
        })
      return Response.json({ error: 'invalid_client' }, { status: 400 })
    }
    const dialogs = []
    let confirm = false
    dialog.showMessageBox = async (_window, options) => {
      dialogs.push(options)
      return { response: confirm ? 1 : 0 }
    }
    const click = async (label) => {
      const find = `[...document.querySelectorAll('button')].find(b => !b.disabled && b.innerText === ${JSON.stringify(label)})`
      await waitUntil(() => evaluate(`!!${find}`))
      await evaluate(`${find}.click(); true`)
    }
    assert.equal((await get()).chatgptAccounts, null)
    await click('ChatGPTの連携を確認')
    available = true
    await click('認証情報を再読み込み')
    await waitUntil(async () => (await get()).chatgptAccounts?.[0]?.status === 'locked')
    readable = true
    await click('認証情報を再読み込み')
    await waitUntil(async () => (await get()).chatgptAccounts?.[0]?.status === 'ready')
    await waitUntil(() => requests.length === 1)
    await waitUntil(() =>
      evaluate("document.querySelector('.plan-settings').innerText.includes('登録をやり直す')"),
    )
    assert.equal((await evaluate(`window.yakusu.forgetChatGPT("${id}")`)).ok, false)
    assert.deepEqual(dialogs, [])
    await click('サインアウト')
    await click('このMacから登録を削除')
    await waitUntil(() => dialogs.length === 1)
    assert.equal(dialogs[0].defaultId, 0)
    assert.equal(dialogs[0].cancelId, 0)
    assert.match(dialogs[0].message, /work@example\.org/)
    assert.equal(JSON.parse(readFileSync(file)).accounts.length, 2)
    confirm = true
    await click('このMacから登録を削除')
    await waitUntil(async () => (await get()).chatgptAccounts.length === 1)
    assert.deepEqual(JSON.parse(readFileSync(file)).accounts, [locked])
    await evaluate(`{
      const picker = document.querySelector(".plan-settings select")
      picker.value = "${locked.id}"
      picker.dispatchEvent(new Event("change", {bubbles:true}))
      true
    }`)
    await click('このMacから登録を削除')
    await waitUntil(async () => (await get()).chatgptAccounts.length === 0)
    assert.deepEqual(JSON.parse(readFileSync(file)), { version: 1, hostId, accounts: [] })
    assert.equal((await get()).settings.translation.kind, 'chatgpt')
    await evaluate('window.yakusu.startTranslation("No fallback")')
    await waitUntil(async () => (await get()).translation.action === 'settings')
    assert.deepEqual(requests, [
      issuer + '/api/accounts/oauth/token',
      issuer + '/.well-known/openid-configuration',
      issuer + '/revoke',
    ])
  }
}
