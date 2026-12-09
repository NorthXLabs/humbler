export function handler(event) {
  console.log(event);
  return { accepted: Boolean(event.key) };
}
