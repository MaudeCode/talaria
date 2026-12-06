import { createFileRoute, redirect } from '@tanstack/react-router'
import { LoginSearchSchema } from '../contracts/url'
import { isAuthenticated } from '../contracts/bootstrap'
import { LoginPage } from '../features/auth/LoginPage'

export const Route = createFileRoute('/login')({
  validateSearch: LoginSearchSchema,
  beforeLoad: ({ context }) => {
    // TAL-2930: the server decides; an older server without the field sends any signed-in browser into the app.
    if (context.bootstrap.login_redirect ?? isAuthenticated(context.bootstrap)) throw redirect({ to: '/' })
  },
  component: LoginRoutePage,
})

function LoginRoutePage() {
  const { next } = Route.useSearch()
  return <LoginPage next={next} />
}
