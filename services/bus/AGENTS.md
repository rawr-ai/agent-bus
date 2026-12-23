# Bus service

Expose the native client through \`./client\`. Construct writer state once for
both interactive and reconciliation calls. Borrow address permits, query
capacity and drain notification from coordination. Keep Effect execution in
Habitat’s bridge and provider construction and transport outside the service.
