"""Read the local game's icon allowlist with a trusted, multibyte x64 CascLib 3 DLL."""
import argparse
import ctypes as c
import json
from pathlib import Path
import re
import subprocess
import tempfile

APP = Path(__file__).resolve().parents[1]
TEXTURES = r"mods\liberty.sc2mod\base.sc2assets\assets\textures"
HANDLE, DWORD = c.c_void_p, c.c_uint32


def extract(game, library, destination):
    dll = c.WinDLL(str(library.resolve(strict=True)), use_last_error=True)

    def bind(function, *args):
        function.restype = c.c_bool
        function.argtypes = args
        return function

    open_storage = bind(dll.CascOpenStorage, c.c_char_p, DWORD, c.POINTER(HANDLE))
    close_storage = bind(dll.CascCloseStorage, HANDLE)
    open_file = bind(dll.CascOpenFile, HANDLE, c.c_char_p, DWORD, DWORD, c.POINTER(HANDLE))
    get_size = bind(dll.CascGetFileSize64, HANDLE, c.POINTER(c.c_uint64))
    read = bind(dll.CascReadFile, HANDLE, c.c_void_p, DWORD, c.POINTER(DWORD))
    close_file = bind(dll.CascCloseFile, HANDLE)

    mapping = json.loads((APP / "resources/sc2-unit-icons.json").read_text(encoding="utf-8"))
    stems = {name for group in ("versus", "other", "map", "upgrades") for name in mapping[group].values()}
    storage = HANDLE()
    if not (game / "SC2Data").is_dir():
        raise ValueError("Choose the StarCraft II folder containing SC2Data.")
    if not open_storage(str(game.resolve()).encode("mbcs"), 0, c.byref(storage)):
        raise c.WinError(c.get_last_error())
    try:
        for stem in sorted(stems):
            if not re.fullmatch(r"btn-[a-z0-9-]+", stem):
                raise ValueError("Unexpected texture name")
            name = stem + ".dds"
            handle = HANDLE()
            if not open_file(storage, (TEXTURES + "\\" + name).encode("ascii"), 0, 0, c.byref(handle)):
                print(f"Unavailable locally: {name}")
                continue
            try:
                size, result = c.c_uint64(), DWORD()
                if not get_size(handle, c.byref(size)) or not 128 <= size.value <= 1024 * 1024:
                    raise ValueError(f"Invalid size for {name}")
                data = c.create_string_buffer(size.value)
                if not read(handle, data, size.value, c.byref(result)) or result.value != size.value:
                    raise OSError(f"Incomplete read: {name}")
                (destination / name).write_bytes(data.raw)
            finally:
                close_file(handle)
    finally:
        close_storage(storage)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--game", type=Path, required=True)
    parser.add_argument("--casclib", type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as work:
        extract(args.game, args.casclib, Path(work))
        subprocess.run(["cargo", "run", "--locked", "--quiet", "--no-default-features",
                        "--example", "convert_unit_icons", "--", work], cwd=APP / "src-tauri", check=True)


if __name__ == "__main__":
    main()
