import {appendFileSync} from 'node:fs'
import {rehearsal} from './publish-r2-release.mjs'

if (process.env.OFFLOOK_TEST_NONCE) {
  if (process.env.PUBLISH === 'true') throw Error('Unexpected rehearsal in production')
  const test = rehearsal(process.env)
  for (const name of ['OFFLOOK_UPDATE_PUBLIC_KEY','OFFLOOK_UPDATE_NEXT_PUBLIC_KEY','OFFLOOK_FEED_BASE']) {
    appendFileSync(process.env.GITHUB_ENV,name+'='+test[name]+'\n')
  }
}
