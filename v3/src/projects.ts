export const normalize = (path: string) =>
  path
    .replace(/^\\\\\?\\/, "")
    .replaceAll("/", "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
export function sameProject(left: string, right: string) {
  return normalize(left) === normalize(right);
}
