import { RateLimiterMemory } from 'rate-limiter-flexible';

const helpPerMinute = parseInt(process.env.RATE_HELP_PER_MINUTE||'30',10);
const createPerHour = parseInt(process.env.RATE_CREATE_SURVEY_PER_HOUR||'3',10);

const helpLimiter = new RateLimiterMemory({ points: helpPerMinute, duration: 60 });
const createLimiter = new RateLimiterMemory({ points: createPerHour, duration: 3600 });

export function rateLimitFlexible(){
  return async (req,res,next)=>{
    try {
      if(req.path.startsWith('/api/surveys') && req.method==='POST'){
        await createLimiter.consume(req.ip);
      } else if(req.path.includes('/verify')){
        await helpLimiter.consume(req.ip);
      }
      next();
    } catch(e){
      return res.status(429).json({error:'rate limit'});
    }
  };
}
