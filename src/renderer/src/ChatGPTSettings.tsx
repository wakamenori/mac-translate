import { useEffect, useRef, useState } from 'react'
import type { ChatGPTModel } from '../../shared/ipc'
import type { ChatGPTAccount, ChatGPTSelection, Settings } from '../../shared/settings'

export function UsageLink({ className, children }: { className: string; children: string }) {
  return (
    <button
      className={className}
      title="ChatGPTで使用量と上限を確認"
      onClick={() => {
        void window.yakusu
          .openLink('https://chatgpt.com/settings/usage')
          .catch(() => console.warn('open-link-failed'))
      }}
    >
      {children}
    </button>
  )
}

const welcomeKey = 'chatgpt-plan-introduction'
function PlanIntroduction({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const confirm = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
    confirm.current?.focus()
    localStorage.setItem(welcomeKey, 'shown')
  }, [])
  return (
    <dialog
      ref={dialog}
      className="plan-intro"
      aria-labelledby="plan-title"
      onCancel={close}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <h3 id="plan-title">ChatGPTプランと連携しました</h3>
      <p>
        モデルを選んで保存すると、翻訳にChatGPTの利用枠を使います。使用量と上限はChatGPTの設定で確認できます。
      </p>
      <div>
        <UsageLink className="plan-link">使用量を確認</UsageLink>
        <button ref={confirm} className="primary-button" onClick={close}>
          わかりました
        </button>
      </div>
    </dialog>
  )
}

type Catalog =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; models: ChatGPTModel[] }

type Props = {
  accounts: ChatGPTAccount[] | null
  saved: Settings['translation']
  selection: ChatGPTSelection | null
  onSelect: (choice: ChatGPTSelection | null) => void
}

export function ChatGPTSettings({ accounts, saved, selection, onSelect }: Props) {
  const [selectedId, setId] = useState(selection?.accountId)
  const id = selectedId ?? accounts?.[0]?.id ?? ''
  const account = accounts?.find((item) => item.id === id)
  const [busy, setBusy] = useState<'signIn' | 'signOut' | 'unlock' | 'forget' | null>(null)
  const signingIn = useRef(false)
  const [message, setMessage] = useState('')
  const [welcome, setWelcome] = useState(false)
  const [catalog, setCatalog] = useState<Catalog>({ kind: 'loading' })
  const [reload, setReload] = useState(0)
  const ready = account?.status === 'ready'
  const retrySignOut = account?.status === 'signOutFailed'
  const previousModel = saved.kind === 'chatgpt' && saved.accountId === id ? saved.model : undefined

  useEffect(() => {
    return () => {
      if (signingIn.current) void window.yakusu.cancelChatGPTSignIn().catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (!ready || busy) return
    let active = true
    setCatalog({ kind: 'loading' })
    void window.yakusu
      .chatGPTModels(id)
      .then((result) => {
        if (!active) return
        if (!result.ok) {
          setCatalog({ kind: 'error', message: result.message })
          return
        }
        const models = result.value
        setCatalog({ kind: 'ready', models })
        const model = previousModel
          ? models.find((item) => item.slug === previousModel)
          : (models.find((item) => item.slug === 'gpt-6-luna') ?? models[0])
        onSelect(model ? { kind: 'chatgpt', accountId: id, model: model.slug } : null)
      })
      .catch(() => {
        if (active) setCatalog({ kind: 'error', message: 'モデルを取得できませんでした' })
      })
    return () => {
      active = false
    }
  }, [id, ready, busy, reload, previousModel, onSelect])

  const signIn = async () => {
    setMessage('')
    signingIn.current = true
    setBusy('signIn')
    try {
      const result = await window.yakusu.signInChatGPT(account ? { accountId: account.id } : {})
      if (!result.ok) {
        setMessage(result.message)
        return
      }
      setId(result.value.id)
      if (result.value.status === 'ready' && !localStorage.getItem(welcomeKey)) setWelcome(true)
    } finally {
      signingIn.current = false
      setBusy(null)
    }
  }

  const signOut = async () => {
    setMessage('')
    setBusy('signOut')
    try {
      const result = await window.yakusu.signOutChatGPT(id)
      if (!result.ok) setMessage(result.message)
      else if (result.value === 'unconfirmed')
        setMessage(
          'このMacからサインアウトしました。連携の解除はChatGPTの「セキュリティとログイン」で確認してください。',
        )
    } finally {
      setBusy(null)
    }
  }
  const retryUnlock = async () => {
    setBusy('unlock')
    setMessage('')
    try {
      const result = await window.yakusu.unlockChatGPT()
      if (!result.ok) setMessage(result.message)
    } catch {
      setMessage('認証情報を読み込めませんでした')
    } finally {
      setBusy(null)
    }
  }
  const forget = async () => {
    setBusy('forget')
    setMessage('')
    try {
      const result = await window.yakusu.forgetChatGPT(id)
      if (!result.ok) setMessage(result.message)
      else if (result.value) {
        const active = saved.kind === 'chatgpt' && saved.accountId !== id ? saved : null
        setId(active?.accountId ?? '')
        onSelect(active)
        setMessage('このMacから登録を削除しました。')
      }
    } catch {
      setMessage('登録を削除できませんでした')
    } finally {
      setBusy(null)
    }
  }
  const forgetButton = (
    <button className="plan-link" disabled={!!busy} onClick={() => void forget()}>
      このMacから登録を削除
    </button>
  )
  const recovery = (
    <>
      <p role="alert" className="small warning">
        認証情報を読み込めません。キーチェーンのロックを解除してから再試行してください。
      </p>
      <div className="plan-actions">
        <button className="plan-link" disabled={!!busy} onClick={() => void retryUnlock()}>
          {busy === 'unlock' ? '読み込み中…' : '認証情報を再読み込み'}
        </button>
        {account?.status === 'locked' && forgetButton}
      </div>
    </>
  )

  return (
    <div className="plan-settings">
      <p className="method-copy">
        ChatGPTの利用枠を使います。許可した場合はクレジットも使います。上限に達してもAPIキーには切り替わりません。
      </p>
      {accounts && accounts.length > 0 && (
        <label className="setting-row">
          アカウント
          <select
            value={account?.id ?? ''}
            disabled={!!busy}
            onChange={(event) => {
              setId(event.target.value)
              setCatalog({ kind: 'loading' })
              setMessage('')
              onSelect(null)
            }}
          >
            {accounts.map(({ id, label, status }) => (
              <option key={id} value={id}>
                {label}
                {saved.kind === 'chatgpt' && saved.accountId === id && status === 'ready'
                  ? '（使用中）'
                  : ''}
              </option>
            ))}
            <option value="">別のアカウントを追加</option>
          </select>
        </label>
      )}
      {!accounts || account?.status === 'locked' ? (
        recovery
      ) : busy === 'signIn' ? (
        <div className="setting-row">
          <span role="status">ブラウザで続けてください</span>
          <button
            className="plan-link"
            onClick={() => {
              void window.yakusu
                .cancelChatGPTSignIn()
                .catch(() => setMessage('キャンセルできませんでした'))
            }}
          >
            キャンセル
          </button>
        </div>
      ) : busy === 'signOut' ? (
        <p className="method-copy" role="status">
          サインアウト中…
        </p>
      ) : (
        <>
          {ready && catalog.kind === 'loading' && (
            <p className="method-copy" role="status">
              モデルを取得中…
            </p>
          )}
          {ready && catalog.kind === 'ready' && (
            <label className="setting-row">
              モデル
              <select
                value={selection?.model ?? ''}
                onChange={(event) =>
                  onSelect({ kind: 'chatgpt', accountId: id, model: event.target.value })
                }
              >
                {!selection && (
                  <option disabled value="">
                    モデルを選択
                  </option>
                )}
                {catalog.models.map(({ slug, name }) => (
                  <option key={slug} value={slug}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {ready && catalog.kind === 'error' && (
            <p role="alert" className="small warning">
              {catalog.message}{' '}
              <button className="plan-link" onClick={() => setReload((n) => n + 1)}>
                再取得
              </button>
            </p>
          )}
          {account?.status === 'consent' && (
            <p className="small warning">
              サインイン済みです。翻訳にはプランの利用許可が必要です。
            </p>
          )}
          {account?.status === 'signedOut' && (
            <p className="method-copy">サインアウトしています。もう一度サインインしてください。</p>
          )}
          {retrySignOut && (
            <p className="small warning" role="alert">
              このMacにサインアウトを保存できませんでした。Yakusuを終了する前に再試行してください。
            </p>
          )}
          {!retrySignOut && (!ready || catalog.kind === 'error') && (
            <>
              <p className="plan-privacy">
                翻訳する文と必要な前後の文をOpenAIに送ります。認証情報とメールアドレスはこのMacで暗号化し、サインアウト後も再連携用に登録情報を残します。
              </p>
              <button
                className="chatgpt-sign-in"
                data-oai-siwc-button=""
                disabled={!!busy}
                onClick={() => {
                  void signIn().catch(() =>
                    setMessage('サインインできませんでした。もう一度お試しください'),
                  )
                }}
              >
                ChatGPT で続行
              </button>
            </>
          )}
          {account?.status === 'signedOut' && <div className="plan-actions">{forgetButton}</div>}
          {account && account.status !== 'signedOut' && (
            <div className="plan-actions">
              <UsageLink className="plan-link">使用量を確認</UsageLink>
              <button
                className="plan-link"
                onClick={() => {
                  void signOut().catch(() =>
                    setMessage('サインアウトできませんでした。もう一度お試しください'),
                  )
                }}
              >
                {retrySignOut ? 'サインアウトを再試行' : 'サインアウト'}
              </button>
            </div>
          )}
        </>
      )}
      {message && (
        <p className="small warning" role="alert">
          {message}
        </p>
      )}
      {welcome && <PlanIntroduction close={() => setWelcome(false)} />}
    </div>
  )
}
