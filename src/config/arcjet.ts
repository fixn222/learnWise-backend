import arcjet , {shield , detectBot , slidingWindow, tokenBucket} from "@arcjet/node";

if (!process.env.ARCJET_KEY) {

    throw new Error("ARCJET_KEY env is required");
    
}

 const aj = arcjet({

  key: process.env.ARCJET_KEY!,
  rules: [
    shield({ mode: "LIVE" }),
    // Create a bot detection rule
    detectBot({
      mode: "LIVE", // Blocks requests. Use "DRY_RUN" to log only
      // Block all bots except the following
      allow: [
        "CATEGORY:SEARCH_ENGINE",
        
      ],
    }),
    // Create a token bucket rate limit. Other algorithms are supported.
   slidingWindow({
    mode : 'LIVE',
    interval : '2s',
    max : 5
   })
  ],
});

export default aj
