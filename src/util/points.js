// Scaled log-based points formula
export function pointsForGoal(goal){
  const base = 5;
  const factor = 5;
  const maxPoints = 18; // clamp upper bound
  const val = Math.floor(base + factor * Math.log10(goal));
  return Math.min(Math.max(val,5), maxPoints);
}
