"""Compile trusted packaged filenames into NSIS removal commands. Run only on the build host."""
from pathlib import Path, PurePosixPath
import re
import sys
import textwrap

# Version 1.8.0 contains no ownership marker. Freeze its shipped inventory.
LEGACY = {
    '': (
        'LICENSE LICENSES.chromium.html chrome_100_percent.pak chrome_200_percent.pak '
        'd3dcompiler_47.dll dxcompiler.dll ffmpeg.dll icudtl.dat overtone.exe overtone_wer.dll '
        'resources.pak snapshot_blob.bin v8_context_snapshot.bin version vk_swiftshader.dll '
        'vk_swiftshader_icd.json vulkan-1.dll '
    ).split(),
    'locales': (
        'af.pak am.pak ar.pak bg.pak bn.pak ca.pak cs.pak da.pak de.pak el.pak en-GB.pak en-US.pak '
        'es-419.pak es.pak et.pak fa.pak fi.pak fil.pak fr.pak gu.pak he.pak hi.pak hr.pak hu.pak '
        'id.pak it.pak ja.pak kn.pak ko.pak lt.pak lv.pak ml.pak mr.pak ms.pak nb.pak nl.pak pl.pak '
        'pt-BR.pak pt-PT.pak ro.pak ru.pak sk.pak sl.pak sr.pak sv.pak sw.pak ta.pak te.pak th.pak '
        'tr.pak uk.pak ur.pak vi.pak zh-CN.pak zh-TW.pak '
    ).split(),
    'resources/app': (
        'main.cjs offline.cjs overtone.ico package.json preload.cjs transport.cjs update-public.pem '
        'update.cjs '
    ).split(),
    'resources/app/dist': (
        'index.html '
    ).split(),
    'resources/app/dist/assets': (
        'index-BtPTWozl.js index-vI_crMTh.css '
    ).split(),
}


def macro(name, files):
    tree = {}
    for filename in files:
        current = tree
        for part in PurePosixPath(filename).parts:
            if part in (".", "..") or not re.fullmatch(r"[a-zA-Z0-9_(). -]+", part):
                raise ValueError(f"Unsafe installer filename {filename!r}")
            current = current.setdefault(part, {})

    lines = [f"!macro {name}"]
    def visit(nodes, directory):
        for part, children in sorted(nodes.items()):
            target = directory + "\\" + part
            if children:
                lines.extend([f'!insertmacro BeginRegularDirectory "{target}"'])
                visit(children, target)
                lines.extend([f'RMDir "{target}"', '!insertmacro EndRegularDirectory'])
            else:
                lines.append(f'!insertmacro DeleteRegularFile "{target}"')
    lines.append('!insertmacro BeginRegularDirectory "$CleanupDir"')
    visit(tree, "$CleanupDir")
    lines.extend(["!insertmacro EndRegularDirectory", "!macroend"])
    return "\n".join(lines)


root, output = map(Path, sys.argv[1:])
current = [item.relative_to(root).as_posix() for item in root.rglob("*") if item.is_file()]
legacy = [str(PurePosixPath(folder, name)) for folder, names in LEGACY.items() for name in names]
output.write_text(macro("CleanCurrentFiles", current) + "\n" + macro("CleanLegacyFiles", legacy) + "\n")
