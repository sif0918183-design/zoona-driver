// Lightweight deployment marker used by the PWA update banner.
module.exports = function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, max-age=0, must-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    const deploymentId = process.env.VERCEL_DEPLOYMENT_ID || null;
    const commitSha = process.env.VERCEL_GIT_COMMIT_SHA || null;
    const version = deploymentId || commitSha || process.env.VERCEL_URL || 'dev';

    return res.status(200).json({
        version,
        deploymentId,
        commitSha,
        builtAt: process.env.VERCEL_GIT_COMMIT_AUTHOR_DATE || null
    });
}
