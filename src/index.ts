import express from 'express';
import subjectRouter from './routes/subjects.route';
import cors from 'cors';
import securityMiddleware from './middleware/security';
import { toNodeHandler } from "better-auth/node";
import { auth } from './lib/auth';
import usersRouter from './routes/users.route'
import classesRouter from './routes/classes.route'
// import AgentAPI from 'apminsight';
// AgentAPI.config();

const app = express();
const PORT = 8000

app.use(express.json());

if (!process.env.FRONTEND_URL) {
    
    throw new Error('FRONTEND_URL is not set in the .env file');
    
}

app.use(cors({
    origin : process.env.FRONTEND_URL ,
    methods : ['GET' , 'POST' , 'PUT' , 'DELETE'],
    credentials : true ,
}))

app.all('/api/auth/*splat', toNodeHandler(auth));

app.use(securityMiddleware);


app.use( '/api/subjects' ,subjectRouter)
app.use( '/api/users' ,usersRouter)
app.use( '/api/classes' ,classesRouter)



app.listen(PORT , ()=>{
     console.log(`Server running at http://localhost:${PORT}`);
})