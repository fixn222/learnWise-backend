import app from './app';
import { env } from './config/env';
import { startNotificationJob } from './lib/notification-job';

app.listen(env.PORT, () => {
    console.log(`Server running at http://localhost:${env.PORT}`);
    if (!env.isTest) startNotificationJob();
});
