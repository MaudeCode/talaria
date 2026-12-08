import { createFileRoute, redirect } from '@tanstack/react-router'
import { LoginSearchSchema } from '../contracts/url'
import { LoginPage } from '../features/auth/LoginPage'

export const Route = createFileRoute('/login')({
  validateSearch: LoginSearchSchema,
  beforeLoad: ({ context }) => {
    // TAL-2930: the server decides whether a signed-in browser leaves the login page.
    if (context.bootstrap.login_redirect) throw redirect({ to: '/' })
  },
  component: LoginRoutePage,
})

function LoginRoutePage() {
  const { next } = Route.useSearch()
  return <LoginPage next={next} />
}
