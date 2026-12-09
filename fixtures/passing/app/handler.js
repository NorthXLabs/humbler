export function handler(event) {
  return { accepted: Boolean(event.key) };
}
