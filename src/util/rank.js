export const RANK_THRESHOLDS = [
  { level:1, min:0 },
  { level:2, min:120 },
  { level:3, min:360 },
  { level:4, min:800 },
  { level:5, min:1600 },
  { level:6, min:2800 },
  { level:7, min:4500 },
  { level:8, min:15000 } // Arch Chancellor of Inquiry
];

export function computeRankLevel(points){
  let lvl = 1;
  for(const r of RANK_THRESHOLDS){ if(points >= r.min) lvl = r.level; }
  return lvl;
}

export function rankName(level){
  switch(level){
    case 1: return 'Curious Novice';
    case 2: return 'Inquisitive Apprentice';
    case 3: return 'Data Disciple';
    case 4: return 'Survey Scholar';
    case 5: return 'Methodologist';
    case 6: return 'Analytic Fellow';
    case 7: return 'Academic Luminary';
    case 8: return 'Arch Chancellor of Inquiry';
    default: return 'Curious Novice';
  }
}
