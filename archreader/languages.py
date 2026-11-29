"""Source extensions used for the reader's scoped static scans."""

from pathlib import PurePosixPath

EXTENSIONS = {
    "Python": "py",
    "JavaScript": "js jsx mjs cjs",
    "TypeScript": "ts tsx mts cts",
    "Java": "java",
    "Kotlin": "kt kts",
    "Scala": "scala",
    "Go": "go",
    "Rust": "rs",
    "C": "c h",
    "C++": "cc cpp cxx hh hpp hxx",
    "C#": "cs",
    "F#": "fs fsx",
    "Objective-C": "m mm",
    "Swift": "swift",
    "Dart": "dart",
    "Ruby": "rb",
    "PHP": "php",
    "Lua": "lua",
    "Perl": "pl pm",
    "R": "r",
    "Shell": "sh bash zsh",
    "Vue": "vue",
    "Svelte": "svelte",
    "SQL": "sql",
    "Elixir": "ex exs",
    "Erlang": "erl hrl",
    "Zig": "zig",
    "Groovy": "groovy",
    "Haskell": "hs",
}
BY_SUFFIX = {
    "." + ext: lang for lang, exts in EXTENSIONS.items() for ext in exts.split()
}


def language(path):
    return BY_SUFFIX.get(PurePosixPath(path).suffix.lower())
