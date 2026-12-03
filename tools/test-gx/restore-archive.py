import os
import shutil
import sys
import tarfile
from pathlib import Path, PurePosixPath

root = Path(sys.argv[1])
links = []
seen = set()
try:
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if not path.parts or path.parts[0] != "data" or ".." in path.parts or path in seen:
                raise ValueError()
            seen.add(path)
            target = root.joinpath(*path.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            if member.isdir():
                target.mkdir(exist_ok=True)
            elif member.isfile():
                with archive.extractfile(member) as source, target.open("xb") as dest:
                    shutil.copyfileobj(source, dest)
                target.chmod(0o600 | (member.mode & 0o100))
            elif member.issym() or member.islnk():
                links.append(member)
            else:
                raise ValueError()
    # Never follow archive links while writing files. Preserve only links within the archive.
    for member in links:
        target = root / member.name
        source = (target.parent if member.issym() else root) / member.linkname
        source = source.resolve()
        if not source.is_relative_to(root / "data"):
            raise ValueError()
        if member.issym():
            target.symlink_to(os.path.relpath(source, target.parent))
        else:
            os.link(source, target)
    home = root / "data/home/nodered"
    manifest = home / "grid-control-config/backup-manifest.txt"
    if not {"type=grid-control-backup", "format=1"}.issubset(manifest.read_text().splitlines()):
        raise ValueError()
    if not (home / ".node-red/settings.js").is_file():
        raise ValueError()
except (OSError, ValueError, tarfile.TarError):
    sys.exit("Invalid or unsupported GX archive, or insufficient temporary storage")
