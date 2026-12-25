import { clientBundle } from '../tsdown.client.ts'

export default clientBundle('@deepseek-ai/dsh-client-runtime', ['lib/types/index.js'], {
  provides: { '@deepseek-ai/dsh-client-store': '.' },
})
