# Bus service

Expose the native client through `./client`. Borrow the process-owned Bus
through the coordination resource. Keep Effect execution in Habitat's bridge
and keep provider construction and transport outside this package.
