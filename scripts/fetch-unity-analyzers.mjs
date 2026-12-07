// Puts Microsoft's Unity analyzers (Microsoft.Unity.Analyzers, MIT) from a pinned NuGet package into
// the Whisk Unity package's Analyzers~ folder, which Unity itself skips (it ignores folders ending in ~).
// The package's project files point C# language servers at them, as Visual Studio's and VS Code's do.
// Skipped when that version is already there. Without a network it's left out, outside CI, so Whisk
// still builds; only the analyzers are missing.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'

const VERSION = '1.28.0'
// The package hash nuget.org publishes for this version (SHA-512, base64).
const SHA512 = 'wK2mKQBXTYibaTVcCH4+2W32wztOFRGB+udOfEbgIw7/zsBxRpSZAyZtlk0MS8g9C30duKrBH054AUTqXBu7Vg=='
const URL = `https://api.nuget.org/v3-flatcontainer/microsoft.unity.analyzers/${VERSION}/microsoft.unity.analyzers.${VERSION}.nupkg`
const DLL = 'analyzers/dotnet/cs/Microsoft.Unity.Analyzers.dll'
const here = join(import.meta.dirname, '..')
const out = join(here, 'unity', 'com.cookiejar.ide.whisk', 'Analyzers~')
const stamp = join(out, 'version.txt')

if (existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === VERSION) {
  console.log(`Unity analyzers ${VERSION} already there.`)
  process.exit(0)
}

/** One file out of a zip archive (a .nupkg is one), found through the archive's central directory. */
function unzipOne(zip, name) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('not a zip archive')
  const count = zip.readUInt16LE(end + 10)
  let entry = zip.readUInt32LE(end + 16)
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(entry + 10)
    const size = zip.readUInt32LE(entry + 20)
    const nameLength = zip.readUInt16LE(entry + 28)
    const extraLength = zip.readUInt16LE(entry + 30)
    const commentLength = zip.readUInt16LE(entry + 32)
    const local = zip.readUInt32LE(entry + 42)
    if (zip.toString('utf8', entry + 46, entry + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const data = zip.subarray(start, start + size)
      return method === 8 ? inflateRawSync(data) : Buffer.from(data)
    }
    entry += 46 + nameLength + extraLength + commentLength
  }
  throw new Error(`${name} isn't in the package`)
}

const LICENSE = `Microsoft.Unity.Analyzers ${VERSION}, from https://github.com/microsoft/Microsoft.Unity.Analyzers

MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`

try {
  const response = await fetch(URL)
  if (!response.ok) throw new Error(`nuget.org answered ${response.status}`)
  const nupkg = Buffer.from(await response.arrayBuffer())
  if (createHash('sha512').update(nupkg).digest('base64') !== SHA512) throw new Error('the package isn’t the one pinned here')
  const dll = unzipOne(nupkg, DLL)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'Microsoft.Unity.Analyzers.dll'), dll)
  writeFileSync(join(out, 'LICENSE.txt'), LICENSE)
  writeFileSync(stamp, VERSION + '\n')
  console.log(`Put the Unity analyzers ${VERSION} in ${out}`)
} catch (e) {
  if (process.env.CI) throw e
  console.warn(`Couldn’t get the Unity analyzers (${e.message}), so this build of Whisk won’t include them.`)
}
