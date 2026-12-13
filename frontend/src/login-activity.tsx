import { api, errorText } from './api'
import type { LoginActivity } from './model'
import { useResource } from './resources'
import { ErrorState, Loading } from './ui'
import './login-activity.css'

const platforms = { web: '网页', android: 'Android', windows: 'Windows' }
const loginTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

function LoginDetails({ login }: { login: LoginActivity }) {
  return <div className="login-activity-details">
    <time dateTime={login.at}>{loginTime.format(new Date(login.at))}</time>
    {login.ip ? <span className="login-activity-ip">{login.ip}</span> : <span className="muted">IP 未知</span>}
    <span className="muted">{platforms[login.platform]} · {login.entry === 'lan' ? '内网' : '外网'}</span>
  </div>
}

export function LoginActivityPage() {
  const { value, loading, error, retry } = useResource(api.loginActivity, true, false)

  return <section className="collection-page login-activity-page" aria-busy={loading || undefined}>
    <header className="page-heading"><h1>登录记录</h1></header>
    {loading && <Loading label="正在载入登录记录" />}
    {error ? <ErrorState message={errorText(error, '暂时无法读取登录记录')} retry={retry} /> : null}
    {value && <>
      <p className="muted">每个账号最近 20 次成功登录，时间按本机时区显示。</p>
      <ul className="login-activity-users" aria-label="各账号的登录记录">
        {value.users.map(({ id, username, logins }) => {
          const [latest, ...earlier] = logins
          return <li key={id} className="login-activity-user">
            <h2>{username}</h2>
            {latest ? <>
              <LoginDetails login={latest} />
              {earlier.length > 0 && <details>
                <summary>更早的记录（{earlier.length} 条）</summary>
                <ul aria-label={`${username} 更早的登录记录`}>
                  {earlier.map((login, index) => <li key={index}><LoginDetails login={login} /></li>)}
                </ul>
              </details>}
            </> : <p className="muted">暂无登录记录</p>}
          </li>
        })}
      </ul>
    </>}
  </section>
}
