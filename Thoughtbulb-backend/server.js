require("dotenv").config();
const express = require("express");
const app = express();
const gen = require("./generator");
const path = require("path");
const cors = require("cors");
const fs = require("fs");
const bodyParser = require("body-parser");
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// Vercel rewrite passes original path as ?__path=<captured-group>.
// Restore req.url so Express routes match the original request path.
app.use((req, _res, next) => {
    const rawPath = req.query && req.query.__path;
    if (rawPath !== undefined) {
        const originalUrl = rawPath ? '/' + rawPath : '/';
        console.log('[URL-FIX] restored req.url from', req.url, 'to', originalUrl);
        req.url = originalUrl;
    }
    next();
});

const admin = require("firebase-admin");
const creds = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({
    credential: admin.credential.cert(creds),
});

const db = admin.firestore();

// ── UUID detection (Supabase proposals use UUID format) ──────────────────────
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Fetch proposal + game data from Supabase (for new CRM proposals) ─────────
async function fetchSupabaseProposal(proposalId) {
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
        throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY env vars are required for UUID proposals');
    }

    const headers = {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
    };

    // 1. Fetch proposal row
    const propRes = await fetch(
        `${SUPABASE_URL}/rest/v1/proposals?id=eq.${proposalId}&select=*&limit=1`,
        { headers }
    );
    if (!propRes.ok) throw new Error(`Supabase proposals fetch failed: ${propRes.status}`);
    const proposals = await propRes.json();
    if (!proposals || proposals.length === 0) throw new Error(`Proposal ${proposalId} not found in Supabase`);
    const proposal = proposals[0];

    const selectedGames = Array.isArray(proposal.selected_games) ? proposal.selected_games : [];
    const activityIds = selectedGames.map((sg) => sg.tb_activity_id).filter(Boolean);

    // 2. Fetch tb_activities for the selected games
    let activities = [];
    if (activityIds.length > 0) {
        const idsParam = `(${activityIds.map((id) => `"${id}"`).join(',')})`;
        const actRes = await fetch(
            `${SUPABASE_URL}/rest/v1/tb_activities?id=in.${idsParam}&select=*`,
            { headers }
        );
        if (!actRes.ok) throw new Error(`Supabase tb_activities fetch failed: ${actRes.status}`);
        activities = await actRes.json();
    }

    // 3. Build game_data array in the format generator.js expects
    //    game.id  = UUID (must match data.game[] entries)
    //    game.data = Firestore-shaped object
    const actMap = {};
    activities.forEach((a) => { actMap[a.id] = a; });

    const game_data = activityIds.map((id) => {
        const a = actMap[id];
        if (!a) return { id, data: {} };
        const outcomes = (a.outcomes_data && a.outcomes_data.outcomes) || [];
        const objPoints = (a.objectives_data && a.objectives_data.points) || [];
        const ws = a.welcome_slide || {};
        return {
            id,
            data: {
                game_name: a.game_name || '',
                game_tagline: a.game_tagline || '',
                game_image: a.game_image_url || '',
                game_image1: a.game_image1_url || '',
                game_image2: a.game_image2_url || '',
                game_icon: a.game_icon_url || '',
                game_logo: a.game_logo_url || '',
                game_welcome_image: a.game_welcome_image_url || '',
                game_welcome: ws.welcome || '',
                game_outcome_1: outcomes[0] || '',
                game_outcome_2: outcomes[1] || '',
                game_outcome_3: outcomes[2] || '',
                game_outcome_4: outcomes[3] || '',
                game_obj_1: objPoints[0] || '',
                game_obj_2: objPoints[1] || '',
                game_obj_3: objPoints[2] || '',
                format: a.format || 'activity',
                program_modules: a.program_modules || [],
                program_post: a.program_post || null,
            },
        };
    });

    // 4. Build material_cost_fees as array (one per selected game)
    //    Uses material_cost_override if set, else material_cost from tb_activities
    const material_cost_fees = selectedGames.map((sg) => {
        const override = sg.material_cost_override;
        if (override !== undefined && override !== null && override !== '') return Number(override);
        const act = actMap[sg.tb_activity_id];
        return act ? Number(act.material_cost || 0) : 0;
    });

    // 5. Normalize custom_notes: CRM stores {game_id, note}, generator expects {id, note}
    let rawNotes = [];
    try {
        rawNotes = Array.isArray(proposal.custom_notes)
            ? proposal.custom_notes
            : (typeof proposal.custom_notes === 'string' ? JSON.parse(proposal.custom_notes) : []);
    } catch (e) { rawNotes = []; }
    const normalizedNotes = rawNotes.map((n) => ({ id: n.game_id || n.id, note: n.note || '', image: n.image || '' }));

    // 6. Build the data object matching generator's expected shape
    const pricing = proposal.pricing || {};
    const facFee = pricing.facilitation_fee;
    const travelFee = pricing.travel_stay_meals;
    const addonFee = pricing.addon_fee;
    const addonDesc = pricing.addon_description || '';
    const oneDayFac = pricing.one_day_facilitation;

    const objs = proposal.objectives || {};
    // default_objective_info may be a string or array; generator uses it as an array
    let defObjInfo = objs.default_objective_info || '';
    if (typeof defObjInfo === 'string') {
        // Try to parse as JSON array, else wrap in array
        try { defObjInfo = JSON.parse(defObjInfo); } catch (e) {
            defObjInfo = defObjInfo ? [defObjInfo] : [];
        }
    }

    const data = {
        company_name: proposal.company_name || '',
        company_logo: proposal.company_logo_url || '',
        inperson: !!proposal.is_inperson,
        virtual: !!proposal.is_virtual,
        inperson_info: proposal.inperson_info || { days: 1, location: '', day1: { date: '', time: 'Full Day', participants: 30 }, day2: { date: '', time: 'Full Day', participants: 30 } },
        virtual_info: proposal.virtual_info || { days: 1, day1: { date: '', time: 'Extended', participants: 30 }, day2: { date: '', time: 'Extended', participants: 30 } },
        game: activityIds,  // array of UUIDs — generator matches these against game_data[i].id
        custom_notes: JSON.stringify(normalizedNotes),
        display_month_only: !!(proposal.display_options && proposal.display_options.display_month_only),
        on_actuals: !!(proposal.display_options && proposal.display_options.on_actuals),
        remove_program_flow: !!(proposal.display_options && proposal.display_options.remove_program_flow),
        default_objective: !!(objs.default_objective),
        default_objective_info: defObjInfo,
        custom_objective: !!(objs.custom_objective),
        custom_objective_info: objs.custom_objective_info || '',
        pricing: {
            facilitation_fee: {
                facilitation: Number(facFee) || 0,
                travel_stay_meals: Number(travelFee) || 0,
                addons: {
                    description: addonDesc,
                    fee: Number(addonFee) || 0,
                },
                one_day: oneDayFac ? { enabled: true, fee: Number(oneDayFac) } : { enabled: false, fee: 0 },
            },
            material_cost_games: Number(pricing.material_cost_games) || 0,
            material_cost_fees,  // ← ARRAY: one entry per selected game
        },
    };

    // Fetch objectives from Firestore (same as old path — shared resource)
    const objs_snap = await db.collection('objectives').doc('L01kupuf27xPC4ZdDsq4').get();

    return { data, game_data, objs_data: objs_snap.data() };
}

app.get("/api/generate/:id", async (req, res) => {
    try {
        const id = req.params.id;

        let proposalData, game_data, objs_data;

        if (UUID_REGEX.test(id)) {
            // New CRM proposal stored in Supabase
            console.log('[generate] UUID detected — fetching from Supabase:', id);
            const result = await fetchSupabaseProposal(id);
            proposalData = result.data;
            game_data = result.game_data;
            objs_data = result.objs_data;
        } else {
            // Legacy BD Tool proposal stored in Firestore
            console.log('[generate] Firestore ID — fetching from Firestore:', id);
            const response = await db.collection("proposals").doc(id).get();
            const obj_response = await db.collection("objectives").doc("L01kupuf27xPC4ZdDsq4").get();
            const game_response = await db.collection("games").get();
            proposalData = response.data();
            objs_data = obj_response.data();
            game_data = game_response.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
        }

        if (await gen.generate(proposalData, objs_data, game_data)) {
            fs.readFile("/tmp/Report.pdf", (err, data) => {
                if (err) return res.status(500).send(err);
                res.contentType("application/pdf");
                res.send(data);
            });
        }
    } catch (error) {
        res.status(500).send('Generate error: ' + error.toString() + '\n' + (error.stack || ''));
    }
});

app.get("/api/preview/:id", async (req, res) => {
    try {
        const id = req.params.id;

        let proposalData, game_data, objs_data;

        if (UUID_REGEX.test(id)) {
            // New CRM proposal stored in Supabase
            console.log('[preview] UUID detected — fetching from Supabase:', id);
            const result = await fetchSupabaseProposal(id);
            proposalData = result.data;
            game_data = result.game_data;
            objs_data = result.objs_data;
        } else {
            // Legacy BD Tool proposal stored in Firestore
            console.log('[preview] Firestore ID — fetching from Firestore:', id);
            const response = await db.collection("proposals").doc(id).get();
            const obj_response = await db.collection("objectives").doc("L01kupuf27xPC4ZdDsq4").get();
            const game_response = await db.collection("games").get();
            proposalData = response.data();
            objs_data = obj_response.data();
            game_data = game_response.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
        }

        let html = await gen.generate(proposalData, objs_data, game_data, true);
        if (!html) {
            return res.status(500).send('generate() returned empty');
        }
        res.send(html);
    } catch (error) {
        res.status(500).send('Preview error: ' + error.toString() + '\n' + (error.stack || ''));
    }
});

app.post("/api/update_password", (req, res) => {
    let email = req.body.email;
    let newPassword = req.body.password;

    if (!email) {
        return res.status(400).json({ msg: "email is missing" });
    }

    if (!newPassword) {
        return res.status(400).json({ msg: "password is missing" });
    }

    admin
        .auth()
        .getUserByEmail(email)
        .then((userRecord) => {
            const uid = userRecord.uid;
            return admin.auth().updateUser(uid, {
                password: newPassword,
            });
        })
        .then(() => {
            console.log("Password updated successfully!");
            return res.status(201).json({ msg: "Password updated successfully!" });
        })
        .catch((error) => {
            console.error("Error updating password:", error);
            return res.status(400).json({ msg: "Password update failed" });
        });
});

app.post("/api/delete_user", async (req, res) => {
    const email = req.body.email;
    if (!email) {
        return res.status(400).json({ msg: "email is missing" });
    }

    admin
        .auth()
        .getUserByEmail(email)
        .then((userRecord) => {
            console.log(userRecord);
            const uid = userRecord.uid;
            return admin.auth().deleteUser(uid);
        })
        .then(() => {
            db.collection("users")
                .where("email", "==", email)
                .get()
                .then((querySnapshot) => {
                    querySnapshot.forEach((doc) => {
                        doc.ref.delete();
                    });
                })
                .catch((error) => {
                    console.log("Error getting documents: ", error);
                });

            console.log("User deleted successfully!");
            return res.status(201).json({ msg: "User deleted successfully!" });
        })
        .catch((error) => {
            console.error("Error deleting user:", error);
            return res.status(400).json({ msg: "User deletion failed" });
        });
});

const { rateLimit } = require("express-rate-limit");

const aiRateLimit = rateLimit({
    windowMs: 60 * 1000, //60 seconds
    max: 6,
    keyGenerator: (req) => req.user.uid,
    message: { error: "Too many requests, try again later" },
});

const verifyFirebaseToken = async (req, res, next) => {
    const token = req.headers.authorization?.split("Bearer ")[1];
    if (!token) return res.status(401).json({ error: "Unauthorized" });
    try {
        req.user = await admin.auth().verifyIdToken(token);
        next();
    } catch {
        return res.status(401).json({ error: "Invalid token" });
    }
};

app.post("/api/ai/chat", verifyFirebaseToken, aiRateLimit, async (req, res) => {
    try {
        const { model, messages } = req.body;
        const response = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            },
            body: JSON.stringify({ model: model || "gpt-3.5-turbo", messages }),
        });
        const data = await response.json();
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post("/api/ai/image", verifyFirebaseToken, aiRateLimit, async (req, res) => {
    try {
        const { prompt, size, background } = req.body;
        if (!prompt) return res.status(400).json({ error: "prompt is required" });
        // Optional size (whitelisted). Default stays landscape for the Notes slide; welcome illustrations ask for portrait.
        const allowedSizes = ["1536x864", "1024x1536", "1536x1024", "1024x1024"];
        const imageSize = allowedSizes.includes(size) ? size : "1536x864";
        const callOpenAI = (body) => fetch("https://api.openai.com/v1/images/generations", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
            body: JSON.stringify(body),
        }).then((r) => r.json());
        let data;
        if (background === "transparent") {
            // Transparent icons: gpt-image-1.5, falling back to gpt-image-1 (both support transparent backgrounds)
            for (const model of ["gpt-image-1.5", "gpt-image-1"]) {
                data = await callOpenAI({ model, prompt, n: 1, size: "1024x1024", quality: "medium", background: "transparent" });
                if (!data.error) break;
            }
        } else {
            data = await callOpenAI({ model: "gpt-image-2", prompt: prompt, n: 1, size: imageSize });
        }
        if (data.error) return res.status(400).json({ error: data.error });
        // gpt-image-1 returns b64_json directly; fall back to URL fetch for other models
        let b64 = data.data[0].b64_json;
        if (!b64 && data.data[0].url) {
            const imgResponse = await fetch(data.data[0].url);
            const arrayBuffer = await imgResponse.arrayBuffer();
            b64 = Buffer.from(arrayBuffer).toString("base64");
        }
        res.json({ b64_json: b64 });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3001;

// Only bind to a port when running locally (not on Vercel serverless)
if (require.main === module) {
    app.listen(PORT, () => {
        console.log("Server running on " + PORT);
    });
}

// Export for Vercel serverless — avoids legacy-server mode where Vercel
// proxies the request using the rewrite *destination* (/server.js) as the
// path instead of the original URL, which caused Express to return 404.
module.exports = app;
