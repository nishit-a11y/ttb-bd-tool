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

// tb_activities row -> the game shape generator.js expects (shared by proposals and pitch decks)
function activityToGame(id, a) {
    if (!a) return { id, data: {} };
    const outcomes = (a.outcomes_data && a.outcomes_data.outcomes) || [];
    const objPoints = (a.objectives_data && a.objectives_data.points) || [];
    const ws = a.welcome_slide || {};
    const dd = a.description_data || {};
    const keyTitles = Array.isArray(dd.title) ? dd.title : [];
    const keyDescs = Array.isArray(dd.description) ? dd.description : [];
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
            game_objective: a.game_objective || (a.objectives_data && a.objectives_data.objective) || '',
            // Key pillars (the 3 colored boxes on the Objective slide)
            key_title1: keyTitles[0] || '',
            key_title2: keyTitles[1] || '',
            key_title3: keyTitles[2] || '',
            key_description1: keyDescs[0] || '',
            key_description2: keyDescs[1] || '',
            key_description3: keyDescs[2] || '',
            game_cover: a.game_cover_url || '',
            game_url: a.game_url || '',
            special_images: Array.isArray(a.special_image_urls) ? a.special_image_urls : [],
            format: a.format || 'activity',
            program_modules: a.program_modules || [],
            program_post: a.program_post || null,
            // Learning model fields (from model_data JSONB column)
            model_elements: (a.model_data && Array.isArray(a.model_data.elements)) ? a.model_data.elements : [],
            model_type: (a.model_data && a.model_data.type) || '',
            model_name: (a.model_data && a.model_data.name) || '',
        },
    };
}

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

    const selectedGames = (Array.isArray(proposal.selected_games) ? proposal.selected_games : [])
        .map((sg, i) => ({ sg, i }))
        .sort((x, y) => {
            const ox = Number.isFinite(Number(x.sg.order)) ? Number(x.sg.order) : x.i;
            const oy = Number.isFinite(Number(y.sg.order)) ? Number(y.sg.order) : y.i;
            return ox - oy || x.i - y.i;
        })
        .map((x) => x.sg);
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

    const game_data = activityIds.map((id) => activityToGame(id, actMap[id]));

    // 4. Fetch person_per_team from pricing_config (same table the CRM uses)
    let person_per_team = 10; // safe fallback
    try {
        const pcRes = await fetch(
            `${SUPABASE_URL}/rest/v1/pricing_config?config_key=eq.fees&select=config_value&limit=1`,
            { headers }
        );
        if (pcRes.ok) {
            const pcRows = await pcRes.json();
            if (pcRows && pcRows[0] && pcRows[0].config_value && pcRows[0].config_value.person_per_team) {
                person_per_team = Number(pcRows[0].config_value.person_per_team);
            }
        }
    } catch (e) {
        console.warn('[fetchSupabaseProposal] could not fetch pricing_config, defaulting person_per_team=10');
    }

    // 5. Build material_cost_fees — computed correctly per activity type, matching old BD Tool logic exactly:
    //    Inperson 1-day : Math.round(day1_pax / person_per_team) * material_cost
    //    Inperson 2-day : MAX( round(day1_pax/ppt)*mc, round(day2_pax/ppt)*mc )
    //    Virtual  1-day : program_fee[ slab(day1_pax) ]
    //    Virtual  2-day : program_fee[ slab(day1_pax) ] + program_fee[ slab(day2_pax) ]
    //    Override set   : use material_cost_override directly (no calculation)
    const _inpersonInfo = proposal.inperson_info || {};
    const _virtualInfo  = proposal.virtual_info  || {};
    const _isInperson   = !!proposal.is_inperson;
    const _isVirtual    = !!proposal.is_virtual;

    function _getVirtualSlab(participants) {
        const p = Number(participants) || 0;
        if (p <= 50)  return 0;
        if (p <= 100) return 1;
        if (p <= 200) return 2;
        if (p <= 350) return 3;
        return 4;
    }

    const material_cost_fees = selectedGames.map((sg) => {
        const override = sg.material_cost_override;
        if (override !== undefined && override !== null && override !== '') return Number(override);
        const act = actMap[sg.tb_activity_id];
        if (!act) return 0;

        const gameType = (act.game_type || 'Inperson').toLowerCase();
        const isVirtualGame = gameType === 'virtual';

        if (isVirtualGame) {
            // Virtual activity: use program_fee slab lookup
            const programFee = Array.isArray(act.program_fee) ? act.program_fee : [0, 0, 0, 0, 0];
            if (_isVirtual && (_virtualInfo.days === 2 || _virtualInfo.days === '2')) {
                const pax1 = Number((_virtualInfo.day1 && _virtualInfo.day1.participants) || 30);
                const pax2 = Number((_virtualInfo.day2 && _virtualInfo.day2.participants) || 30);
                return Number(programFee[_getVirtualSlab(pax1)] || 0) + Number(programFee[_getVirtualSlab(pax2)] || 0);
            } else {
                const pax = Number((_virtualInfo.day1 && _virtualInfo.day1.participants) ||
                                   (_inpersonInfo.day1 && _inpersonInfo.day1.participants) || 30);
                return Number(programFee[_getVirtualSlab(pax)] || 0);
            }
        } else {
            // Inperson activity: round(participants / person_per_team) * material_cost
            const matCost = Number(act.material_cost || 0);
            if (matCost === 0) return 0;
            if (_isInperson && (_inpersonInfo.days === 2 || _inpersonInfo.days === '2')) {
                const pax1 = Number((_inpersonInfo.day1 && _inpersonInfo.day1.participants) || 30);
                const pax2 = Number((_inpersonInfo.day2 && _inpersonInfo.day2.participants) || 30);
                const cost1 = Math.round(pax1 / person_per_team) * matCost;
                const cost2 = Math.round(pax2 / person_per_team) * matCost;
                return Math.max(cost1, cost2);
            } else {
                const pax = Number((_inpersonInfo.day1 && _inpersonInfo.day1.participants) ||
                                   (_virtualInfo.day1 && _virtualInfo.day1.participants) || 30);
                return Math.round(pax / person_per_team) * matCost;
            }
        }
    });

    // 6. Normalize custom_notes: CRM stores {game_id, note}, generator expects {id, note}
    let rawNotes = [];
    try {
        rawNotes = Array.isArray(proposal.custom_notes)
            ? proposal.custom_notes
            : (typeof proposal.custom_notes === 'string' ? JSON.parse(proposal.custom_notes) : []);
    } catch (e) { rawNotes = []; }
    // Migrated notes reference old Firestore game ids -> map them to tb_activities UUIDs via firestore_id
    const fsToUuid = {};
    activities.forEach((a) => { if (a.firestore_id) fsToUuid[a.firestore_id] = a.id; });
    const normalizedNotes = rawNotes.map((n) => {
        const rawId = n.game_id || n.id;
        const id = actMap[rawId] ? rawId : (fsToUuid[rawId] || rawId);
        return { id, note: n.note || '', image: n.image || '' };
    });

    // 7. Build the data object matching generator's expected shape
    const pricing = proposal.pricing || {};
    const facFee = pricing.facilitation_fee;
    const travelFee = pricing.travel_stay_meals;
    const addonFee = pricing.addon_fee;
    const addonDesc = pricing.addon_description || '';
    const oneDayFac = pricing.one_day_facilitation;
    const _ipDays = proposal.inperson_info && (proposal.inperson_info.days === 2 || proposal.inperson_info.days === '2');
    const oneDayEnabled = !!proposal.is_inperson && _ipDays && (
        pricing.one_day_fac_enabled !== undefined ? !!pricing.one_day_fac_enabled : Number(oneDayFac) > 0
    );

    const objs = proposal.objectives || {};
    // Two stored shapes: migrated rows use {default, default_info, custom, custom_info};
    // CRM-created rows use {default_objective, default_objective_info, custom_objective, custom_objective_info}.
    const objDefault = objs.default_objective !== undefined ? objs.default_objective : objs.default;
    const objCustom = objs.custom_objective !== undefined ? objs.custom_objective : objs.custom;
    const objCustomInfo = objs.custom_objective_info !== undefined ? objs.custom_objective_info : objs.custom_info;
    // default info may be a string or array; generator uses it as an array
    let defObjInfo = (objs.default_objective_info !== undefined && objs.default_objective_info !== '')
        ? objs.default_objective_info
        : (objs.default_info || '');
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
        default_objective: !!objDefault,
        default_objective_info: defObjInfo,
        custom_objective: !!objCustom,
        custom_objective_info: objCustomInfo || '',
        pricing: {
            facilitation_fee: {
                facilitation: Number(facFee) || 0,
                travel_stay_meals: Number(travelFee) || 0,
                addons: {
                    description: addonDesc,
                    fee: Number(addonFee) || 0,
                },
                // Old tool: one_day only when inperson && 2 days && checkbox enabled (Proposal.js:1688).
                // CRM rows carry one_day_fac_enabled; migrated rows only have a non-zero fee when it was enabled.
                one_day: (oneDayEnabled && Number(oneDayFac) > 0) ? { enabled: true, fee: Number(oneDayFac) } : { enabled: false, fee: 0 },
            },
            material_cost_games: Number(pricing.material_cost_games) || 0,
            material_cost_fees,  // ← ARRAY: one entry per selected game
        },
    };

    // Objective images: read from Supabase pricing_config('objectives'); Firestore only as a fallback.
    let objs_data = null;
    try {
        const oRes = await fetch(
            `${SUPABASE_URL}/rest/v1/pricing_config?config_key=eq.objectives&select=config_value&limit=1`,
            { headers }
        );
        if (oRes.ok) {
            const rows = await oRes.json();
            if (rows && rows[0] && rows[0].config_value) objs_data = rows[0].config_value;
        }
    } catch (e) { console.warn('[fetchSupabaseProposal] objectives config not loaded', e.message); }

    // Supabase-only: no Firestore reads on this path
    return { data, game_data, objs_data: objs_data || {} };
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

// ── Pitch deck (CRM "Pitch" section): the proposal's activity slides only — no cover, objectives, flow or pricing —
//    plus case-study slides after each activity. Called server-to-server by the CRM.
app.post("/api/pitch", async (req, res) => {
    try {
        const svc = req.headers["x-service-key"];
        if (!svc || !process.env.SUPABASE_SERVICE_KEY || svc !== process.env.SUPABASE_SERVICE_KEY) return res.status(401).send("Unauthorized");
        const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).filter((x) => UUID_REGEX.test(String(x))).slice(0, 12);
        if (!ids.length) return res.status(400).send("No activities");
        const caseStudies = (req.body && req.body.case_studies) || {};
        const headers = { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` };
        const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/tb_activities?id=in.(${ids.map((i) => `"${i}"`).join(",")})&select=*`, { headers });
        if (!r.ok) throw new Error("tb_activities fetch failed: " + r.status);
        const rows = await r.json();
        const byId = {}; rows.forEach((a) => { byId[a.id] = a; });
        const game_data = ids.filter((id) => byId[id]).map((id) => {
            const g = activityToGame(id, byId[id]);
            g.data.case_studies = Array.isArray(caseStudies[id]) ? caseStudies[id].slice(0, 3) : [];
            return g;
        });
        const allVirtual = rows.length && rows.every((a) => String(a.game_type || "").toLowerCase() === "virtual");
        const day = { date: "", time: "Full Day", participants: 30 };
        const data = {
            pitch: true,
            company_name: "", company_logo: "",
            inperson: !allVirtual, virtual: !!allVirtual,
            inperson_info: { days: 1, location: "", day1: { ...day }, day2: { ...day } },
            virtual_info: { days: 1, day1: { ...day, time: "Extended" }, day2: { ...day, time: "Extended" } },
            game: game_data.map((g) => g.id),
            custom_notes: "[]",
            display_month_only: false, on_actuals: false, remove_program_flow: true,
            default_objective: false, default_objective_info: [], custom_objective: false, custom_objective_info: "",
            pricing: { facilitation_fee: { facilitation: 0, travel_stay_meals: 0, addons: { description: "", fee: 0 }, one_day: { enabled: false, fee: 0 } }, material_cost_games: 0, material_cost_fees: game_data.map(() => 0) },
        };
        const html = await gen.generate(data, {}, game_data, true);
        if (!html) return res.status(500).send("generate() returned empty");
        res.set("Content-Type", "text/html; charset=utf-8").send(html);
    } catch (error) {
        res.status(500).send("Pitch error: " + error.toString());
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
    // CRM background jobs (Gmail sync) authenticate server-to-server and are not user-rate-limited
    skip: (req) => req.user && req.user.uid === "crm-service",
    message: { error: "Too many requests, try again later" },
});

// Accepts either a Firebase ID token (old BD tool) or a Supabase access token (CRM at crm.eskoops.com).
const verifyFirebaseToken = async (req, res, next) => {
    // Server-to-server calls from the CRM (scheduled Gmail sync) — both projects hold the same Supabase service key
    const svc = req.headers["x-service-key"];
    if (svc && process.env.SUPABASE_SERVICE_KEY && svc === process.env.SUPABASE_SERVICE_KEY) {
        req.user = { uid: "crm-service" };
        return next();
    }
    const token = req.headers.authorization?.split("Bearer ")[1];
    if (!token) return res.status(401).json({ error: "Unauthorized" });
    try {
        req.user = await admin.auth().verifyIdToken(token);
        return next();
    } catch { /* not a Firebase token — try Supabase */ }
    try {
        const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
            headers: { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` },
        });
        if (r.ok) {
            const u = await r.json();
            if (u && u.id) { req.user = { uid: `sb:${u.id}`, email: u.email }; return next(); }
        }
    } catch { /* fall through */ }
    return res.status(401).json({ error: "Invalid token" });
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
            // gpt-image-1 has been retired by OpenAI; try current models, keep every error for diagnosis
            const errs = [];
            for (const model of ["gpt-image-1.5", "gpt-image-2", "gpt-image-1"]) {
                data = await callOpenAI({ model, prompt, n: 1, size: "1024x1024", quality: "medium", background: "transparent" });
                if (!data.error) break;
                errs.push(`${model}: ${data.error.message || JSON.stringify(data.error)}`);
            }
            if (data.error) {
                // No transparent-capable model on this key: render on plain white; the CRM client removes the white
                // background (flood fill from the edges) before trimming/centring the icon.
                const whitePrompt = String(prompt).replace(/fully transparent background|transparent background/gi, "plain solid pure white (#FFFFFF) background") +
                    " The background must be a flat, solid pure white (#FFFFFF) with no shadow, gradient or texture around the object.";
                data = await callOpenAI({ model: "gpt-image-2", prompt: whitePrompt, n: 1, size: "1024x1024" });
                if (data.error) data = { error: { message: errs.concat(`gpt-image-2 (white): ${data.error.message || ""}`).join(" | ") } };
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
