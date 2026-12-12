import { createClient } from '@supabase/supabase-js';
import { verifyToken } from './_token-utils.js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const supabase = SUPABASE_URL && SUPABASE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_KEY)
    : null;

export default async function handler(req, res) {
    // Enable CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    if (!supabase) {
        return res.status(503).json({ success: false, error: 'Supabase server configuration is unavailable' });
    }

    try {
        let session;
        try {
            session = verifyToken(req);
        } catch (tokenError) {
            return res.status(401).json({ success: false, error: tokenError.message });
        }
        if (session.role !== 'passenger') {
            return res.status(403).json({ success: false, error: 'هذه العملية متاحة للراكب فقط' });
        }

        const { driverId } = req.body;

        if (!driverId) {
            return res.status(400).json({ success: false, error: 'driverId is required' });
        }

        // التحديث للتحقق من fcm_token وحالة حظر السائق
        console.log(`[check-driver-linked] Checking FCM token & ban status for driver: ${driverId}`);
        const { data, error } = await supabase
            .from('drivers')
            .select('fcm_token, is_banned, ban_until')
            .eq('id', driverId)
            .single();

        if (error || !data) {
            console.warn(`[check-driver-linked] Driver not found or error: ${driverId}`, error);
            return res.status(200).json({ linked: false });
        }

        const isBanned = data.is_banned && data.ban_until && new Date(data.ban_until) > new Date();
        if (isBanned) {
            console.log(`[check-driver-linked] Driver ${driverId} is banned until ${data.ban_until}. Marking as unlinked.`);
            return res.status(200).json({ linked: false, is_banned: true });
        }

        const fcmToken = data.fcm_token;
        // التحقق من وجود التوكن وأنه ليس القيمة "false" كما ورد في البلاغ
        const isLinked = !!fcmToken && fcmToken !== 'false';

        console.log(`[check-driver-linked] Driver ${driverId} linked status (FCM): ${isLinked}`);

        return res.status(200).json({ linked: isLinked });

    } catch (error) {
        console.error('Error in check-driver-linked:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
}
