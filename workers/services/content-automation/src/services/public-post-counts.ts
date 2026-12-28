// Stable per post across requests and deployments. Never write offsets to analytics.
export function publicPostOffsets(postId: number, authorId: number | null | undefined) {
  if (authorId !== 1) return { views: 0, likes: 0 };
  let seed = 5381;
  for (const digit of String(postId)) seed = Math.imul(seed, 33) ^ digit.charCodeAt(0);
  const bits = Math.imul(seed ^ (seed >>> 16), 0x9e3779b1) >>> 0;
  const views = 60 + (bits % 241);
  return { views, likes: Math.round(views * (4 + ((bits >>> 16) % 7)) / 100) };
}
