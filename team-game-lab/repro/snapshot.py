"""Export tracked AutoPlay sources or audit an existing installation. Never start jobs."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

LAB = Path(__file__).resolve().parents[1]
ONGOING = Path('training/autoresearch/ongoing')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sources(historical):
    names = subprocess.check_output(['git', 'ls-files', '-z', '--', '.'], cwd=LAB)
    for name in names.decode().strip('\0').split('\0'):
        p = Path(name)
        if p.parts[0] in {'blog', 'repro'} or name == '.gitignore':
            continue
        if p.parts[0] == 'server':
            dest = p.relative_to('server')
        else:
            dest = Path('app') / p
        src = LAB / p
        if historical:
            if dest == Path('app/qwen_planner.py'):
                src = LAB / 'repro/001' / dest
            elif dest.parent == ONGOING and (LAB / 'repro/001/ongoing' / p.name).exists():
                src = LAB / 'repro/001/ongoing' / p.name
        data = src.read_bytes().replace(b'__HOME__/', str(Path.home()).encode() + b'/')
        yield dest, data, src.stat().st_mode & 0o755


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['export', 'verify'])
    parser.add_argument('root', type=Path)
    parser.add_argument('--replay-001', type=Path, metavar='PRIVATE_ROOT')
    args = parser.parse_args()
    target = args.root.resolve()
    export = args.mode == 'export'
    if export:
        if target.is_relative_to(LAB.parent):
            parser.error('choose a new directory outside this checkout')
        target.mkdir(mode=0o700, parents=True, exist_ok=False)
    expected = {}
    if args.replay_001:
        recipe = json.loads((LAB / 'repro/001/recipe.json').read_text())
        expected = recipe['hashes'].copy()
    errors = count = 0
    for path, data, mode in sources(args.replay_001):
        f = target / path
        if str(path) in expected and digest(data) != expected.pop(str(path)):
            raise SystemExit(f'historical code mismatch: {path}')
        if export:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(data)
            f.chmod(mode)
        if not f.is_file() or digest(f.read_bytes()) != digest(data):
            print('different' if f.exists() else 'missing', path)
            errors += 1
        count += 1
    if args.replay_001:
        private = args.replay_001.resolve()
        if any(not p.startswith('lumine2/') for p in expected):
            raise SystemExit('missing historical sources')
        for path in [*map(Path, expected), Path('lumine2/.active-config.json'),
                     Path('lumine2/src/Lumine2-main/client/lumine2_client/model/action_protocol.py'), ONGOING/'runs/001']:
            source = private / path
            link = target / path
            if not source.exists():
                raise SystemExit(f'missing local input: {path}')
            if export:
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(source)
            if link.resolve() != source.resolve():
                raise SystemExit(f'wrong local input: {path}')
        manifest = json.loads((target/ONGOING/'runs/001/manifest.json').read_text())
        if (manifest['seed'] != recipe['seed']
                or any(manifest['cfg'][k] != v for k, v in recipe['cfg'].items())
                or any(manifest['env'][k] != v for k, v in recipe['env'].items())
                or any(manifest['env']['hashes'][k] != v for k, v in recipe['hashes'].items())):
            raise SystemExit('private recipe mismatch')
        run = target/ONGOING/'runs/001'
        checked = 0
        for log in ('capture.jsonl', 'live.jsonl'):
            for line in (run/log).read_text().splitlines():
                entry = json.loads(line)
                if digest((run/entry['frame']).read_bytes()) != entry['sha']:
                    raise SystemExit('evaluation frame mismatch')
                checked += 1
        print(checked, 'evaluation frame checks passed')
        for row in manifest['rows']:
            frame = Path(row['frame'])
            if digest(frame.read_bytes()) != frame.stem:
                raise SystemExit('private frame mismatch')
        print(len(manifest['rows']), 'private frame checks passed. Model hashes checked at replay time.')
    print(count, 'source files checked,', errors, 'differences')
    raise SystemExit(bool(errors))


if __name__ == '__main__':
    main()
