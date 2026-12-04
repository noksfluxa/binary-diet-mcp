# Build recipes

Rebuild the same commit and target with one changed setting. Keep release signing, asset selection, CPU architecture, and runtime workload comparable. Test startup, diagnostics, and representative tasks for each candidate.

| Largest contributor | Experiment to measure |
| --- | --- |
| Debug sections or symbol files | Keep separately archived debug symbols. Compare a release build or `binary-diet strip` on an unsigned copy. |
| C or C++ code | Compare your compiler's size optimization with the current release flags. Read the linker map to see which objects pulled in code. Test dead-section elimination and link-time optimization separately. |
| Rust code | Compare `cargo build --release` against a profile with `opt-level = "s"` or `"z"`. Test `lto = "thin"` separately. Review features that pull in large dependency trees. [Cargo profiles](https://doc.rust-lang.org/cargo/reference/profiles.html) |
| C# Native AOT | Compare `dotnet publish -c Release -p:OptimizationPreference=Size` with the same publish settings and runtime identifier. Confirm reflection-sensitive features and keep symbols separately. [Native AOT size optimization](https://learn.microsoft.com/en-us/dotnet/core/deploying/native-aot/optimizing) |
| APK, AAB, IPA, or app folder | Identify the largest native architecture slices, duplicate libraries, and media. Compare the artifact actually delivered to the user, including per-platform splits. |
| JavaScript, CSS, or Wasm files | Use the bundler manifest or source maps to identify module ownership. Compare tree shaking, smaller dependencies, and lazy-loaded routes. Measure compressed transfer and startup work separately. |
| High RSS | Compare the same warmed-up workload. On Linux, inspect PSS and mapping groups before choosing an allocator or changing caches. Use your platform's memory profiler to attribute anonymous allocations to call sites. |
