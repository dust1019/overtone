import { readFileSync, writeFileSync } from 'node:fs'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

const [, , appPath, iconPath] = process.argv
const app = NtExecutable.from(readFileSync(appPath), { ignoreCert: true })
const resources = NtExecutableResource.from(app)
const groups = Resource.IconGroupEntry.fromEntries(resources.entries)
if (!groups.length) throw new Error('Electron runtime has no application icon group')
const icons = Data.IconFile.from(readFileSync(iconPath)).icons.map(icon => icon.data)
for (const { id, lang } of groups) {
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icons)
}
resources.outputResource(app)
writeFileSync(appPath, Buffer.from(app.generate()))
