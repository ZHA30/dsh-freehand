import { readFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const parts = /^([1-9]\d{3})(0[1-9]|1[0-2])\.([1-9]|[12]\d|3[01])\.(0|[1-9]\d*)$/.exec(version)
const [, year, month, day] = parts?.map(Number) ?? []
if (!parts || new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
  throw new Error(`Expected a real calendar date in YYYYMM.D.P format (e.g. 202701.2.0), got ${version}`)
}
const tag = process.argv[2]
if (tag !== undefined && tag !== `v${version}`) {
  throw new Error(`Expected release tag v${version}, got ${tag}`)
}
console.log(`Release version verified: ${version}`)
