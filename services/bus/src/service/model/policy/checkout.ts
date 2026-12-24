// Checkout names describe the caller's machine. A relative name has no meaning on the writer.
export const isAbsoluteCheckout = (path: string) => path.startsWith("/");

/** Reduce an absolute POSIX checkout name lexically. Parent references stop at the root. */
export const normalizeCheckout = (path: string) => {
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== "" && segment !== ".") parts.push(segment);
  }
  return `/${parts.join("/")}`;
};

export const checkoutMatches = (alias: string, cwd: string) => {
  if (!isAbsoluteCheckout(alias) || !isAbsoluteCheckout(cwd)) return false;
  const root = normalizeCheckout(alias);
  const checkout = normalizeCheckout(cwd);
  return root === "/" || checkout === root || checkout.startsWith(`${root}/`);
};
