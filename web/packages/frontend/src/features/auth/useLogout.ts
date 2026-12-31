import { dropKeptSends, teardownAll } from '../../stream/connection'
import * as api from '../../api/endpoints'
import { appUrl } from '../../lib/appRoot'
import { resetIdentityCache } from '../../api/queryClient'

export function useLogout() {
  return async () => {
    let destination = appUrl('login').href
    try {
      // TAL-2930: a trusted-proxy install may name its own sign-out page; the server returns only an HTTP(S) one.
      destination = (await api.logout()).trusted_logout_url ?? destination
    } finally {
      teardownAll()
      dropKeptSends()
      resetIdentityCache()
      window.location.assign(destination)
    }
  }
}
