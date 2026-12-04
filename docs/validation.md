# Validation and measurement definitions

Logical disk bytes come from regular files and archive lengths. Packed entry bytes come from ZIP directory records. Link-map bytes represent layout ranges inside output sections. RSS and PSS come from a running process and include shared-page behavior. Reconcile measurements when they describe the same unit and scope.

| Evidence | Reference and acceptance criterion |
| --- | --- |
| Native sections | Compare names, disk bytes and zero-fill handling against .NET PEReader on Windows, `readelf` on Linux and `otool` on macOS. Require exact agreement for the same byte definition. [PE format](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format) · [LLVM Object Reader](https://llvm.org/docs/CommandGuide/llvm-readobj.html) |
| Dependency closure | Validate architecture, search directories, duplicate names, cycles, delay loads and unresolved edges as separate cases. [Windows loader search order](https://learn.microsoft.com/en-us/windows/win32/dlls/dynamic-link-library-search-order) · [Linux dynamic linker](https://man7.org/linux/man-pages/man8/ld.so.8.html) |
| Publish projection | Compare the selected paths and legal files in a staging copy. Run a matching smoke test and record the actual delta. [.NET host design](https://github.com/dotnet/runtime/blob/main/docs/design/features/host-probing.md) |
| Link-map attribution | Compare reported input contributions with the emitted map. Include aliases, overlapping ownership, discarded symbols and section holes. [Bloaty](https://github.com/google/bloaty) · [LLD map writer](https://github.com/llvm/llvm-project/blob/main/lld/ELF/MapFile.cpp) |

Record the tool version, input hash or build identity, build target, operating system, compiler, checked metrics, and any skipped cases. A declared dependency demonstrates a link record. Trace actual loads under the tested workload before changing optional libraries, loader paths, or plugins.
