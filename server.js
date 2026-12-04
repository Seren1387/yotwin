require('dotenv').config();
const express = require('express');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { Resend } = require('resend');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const PLATFORMS = ['Instagram', 'Snapchat', 'Reddit', 'X (Twitter)', 'Discord', 'Facebook'];
const STAR_SIGNS = ['', 'Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo', 'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces'];

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const resendFrom = process.env.RESEND_FROM || 'Yotwin <onboarding@resend.dev>';
const geminiKeys = (process.env.GEMINI_KEYS || process.env.GEMINI_API_KEY || '')
  .split(',')
  .map((key) => key.trim())
  .filter(Boolean);
let geminiKeyIndex = 0;

function shouldRotateGeminiKey(error) {
  return error && (error.status === 429 || error.status === 503 || /\b429\b|\b503\b|resource.?exhausted|rate limit|service unavailable/i.test(error.message || ''));
}

async function withGeminiKeyRotation(modelName, action) {
  if (!geminiKeys.length) throw new Error('No Gemini API key is configured.');
  let lastError;
  for (let attempt = 0; attempt < geminiKeys.length; attempt += 1) {
    const keyIndex = (geminiKeyIndex + attempt) % geminiKeys.length;
    const model = new GoogleGenerativeAI(geminiKeys[keyIndex]).getGenerativeModel({ model: modelName });
    try {
      const result = await action(model);
      geminiKeyIndex = keyIndex;
      return result;
    } catch (error) {
      lastError = error;
      if (!shouldRotateGeminiKey(error)) throw error;
    }
  }
  throw lastError;
}

app.use(express.static('public'));
app.use(express.json());

function formatSocialHandle(platform, rawId) {
  const value = String(rawId || '').trim();
  if (!PLATFORMS.includes(platform) || !value) return '';
  if (platform === 'Instagram' || platform === 'X (Twitter)') return `${platform}: ${value.startsWith('@') ? value : `@${value}`}`;
  if (platform === 'Reddit') return `Reddit: u/${value.replace(/^u\//i, '')}`;
  return `${platform}: ${value}`;
}

function isValidGmail(email) {
  return /^[a-zA-Z0-9._%+-]+@gmail\.com$/i.test(String(email || '').trim());
}

const isSeedEmail = (email) => String(email || '').toLowerCase().endsWith('@seed.local');

async function sendTeaserEmail({ to, subject, href, buttonText }) {
  if (!resend || !to) return;
  try {
    await resend.emails.send({
      from: resendFrom,
      to,
      subject,
      html: `<p>You have a new Spotify Twin match on Yotwin.</p><p><a href="${href}">${buttonText}</a></p>`,
    });
  } catch (error) {
    console.warn('Resend email failed:', error.message);
  }
}

app.post('/api/match', upload.single('screenshot'), async (req, res) => {
  try {
    const { email, platform, socialId, age, gender, starSign } = req.body;
    const file = req.file;
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPlatform = String(platform || '').trim();
    const rawSocialId = String(socialId || '').trim();
    const cleanAge = Number(age);
    const cleanGender = String(gender || '').trim();
    const genders = ['', 'Female', 'Male', 'Non-binary'];
    const cleanStarSign = String(starSign || '').trim();

    if (!isValidGmail(cleanEmail)) {
      return res.status(400).json({ error: 'Please use a valid @gmail.com address' });
    }
    if (!file || !cleanEmail || !rawSocialId || !PLATFORMS.includes(cleanPlatform) || !genders.includes(cleanGender) || !STAR_SIGNS.includes(cleanStarSign) || !Number.isInteger(cleanAge) || cleanAge < 13 || cleanAge > 99) {
      return res.status(400).json({ error: 'Please provide a screenshot, email, platform, username/ID, and a valid age.' });
    }

    const socialHandle = formatSocialHandle(cleanPlatform, rawSocialId);

    // 1. Upload image to Supabase Storage
    const ext = file.originalname.split('.').pop() || 'png';
    const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.${ext}`;
    const fileBlob = new Blob([file.buffer], { type: file.mimetype });

    const { error: uploadError } = await supabase.storage
      .from('screenshots')
      .upload(fileName, fileBlob, { contentType: file.mimetype });

    if (uploadError) throw uploadError;

    const { data: { publicUrl } } = supabase.storage
      .from('screenshots')
      .getPublicUrl(fileName);

    // 2. Extract artists & songs with FREE Gemini Vision
    const imagePart = {
      inlineData: {
        data: file.buffer.toString('base64'),
        mimeType: file.mimetype,
      },
    };

    const prompt =
      'Extract ONLY artist names and song titles visible in this music screenshot. Do NOT include genres, moods, categories, headings, years, or generic labels (for example: Pop, Rock, Hip-Hop, Indie). Return ONLY a comma-separated list of clean artist names and song titles.';
    const visionResult = await withGeminiKeyRotation('gemini-3.5-flash-lite', (model) => model.generateContent([prompt, imagePart]));
    const extractedText = visionResult.response.text().trim() || 'Unknown music';
    const genericGenres = new Set([
      'pop', 'rock', 'hip hop', 'hip-hop', 'rap', 'r&b', 'rnb', 'indie', 'alternative',
      'country', 'jazz', 'classical', 'electronic', 'edm', 'dance', 'metal', 'punk', 'folk',
      'reggae', 'latin', 'k-pop', 'kpop', 'soul', 'blues', 'ambient', 'soundtrack',
    ]);
    const artistsArray = extractedText
      .split(',')
      .map((s) => s.trim())
      .filter((value) => value && !genericGenres.has(value.toLowerCase()));
    const newExtractedArtists = artistsArray;
    const newScreenshot = { url: publicUrl, artists: newExtractedArtists };

    // 3. Find any profile connected to this email or social handle, then merge its taste.
    const [byEmail, byHandle] = await Promise.all([
      supabase.from('profiles').select('image_url, image_urls, screenshots_meta, extracted_artists').eq('email', cleanEmail),
      supabase.from('profiles').select('image_url, image_urls, screenshots_meta, extracted_artists').eq('social_handle', socialHandle),
    ]);
    if (byEmail.error) throw byEmail.error;
    if (byHandle.error) throw byHandle.error;

    const existingProfiles = [...(byEmail.data || []), ...(byHandle.data || [])];
    const uniqueStrings = (values) => [...new Map(
      values
        .filter((value) => typeof value === 'string' && value.trim())
        .map((value) => [value.trim().toLowerCase(), value.trim()])
    ).values()];
    const previousScreenshots = existingProfiles.flatMap((profile) => {
      const metadata = Array.isArray(profile.screenshots_meta) ? profile.screenshots_meta : [];
      const validMetadata = metadata
        .filter((screenshot) => screenshot && typeof screenshot.url === 'string')
        .map((screenshot) => ({
          url: screenshot.url,
          artists: uniqueStrings(Array.isArray(screenshot.artists) ? screenshot.artists : []),
        }));
      if (validMetadata.length) return validMetadata;

      // Backfill older profiles that predate screenshots_meta.
      return uniqueStrings([...(profile.image_urls || []), profile.image_url])
        .map((url) => ({ url, artists: Array.isArray(profile.extracted_artists) ? profile.extracted_artists : [] }));
    });
    const screenshotByUrl = new Map();
    [...previousScreenshots, newScreenshot].forEach((screenshot) => {
      const url = typeof screenshot.url === 'string' ? screenshot.url.trim() : '';
      if (!url) return;
      const key = url.toLowerCase();
      screenshotByUrl.delete(key);
      screenshotByUrl.set(key, { url, artists: uniqueStrings(screenshot.artists || []) });
    });
    const screenshotsMeta = [...screenshotByUrl.values()].slice(-4);
    const mergedImageUrls = screenshotsMeta.map((screenshot) => screenshot.url);
    const previousArtists = existingProfiles.flatMap((profile) =>
      Array.isArray(profile.extracted_artists) ? profile.extracted_artists : []
    );
    const combinedArtists = uniqueStrings([...previousArtists, ...artistsArray]);
    const combinedText = combinedArtists.join(', ') || 'Unknown music';

    // 4. Create a 768-dim embedding from the combined screenshots' taste.
    const embedResult = await withGeminiKeyRotation('gemini-embedding-001', (model) => model.embedContent({
      content: { parts: [{ text: combinedText }] },
      outputDimensionality: 768,
    }));
    const embedding = embedResult.embedding.values;

    // 5. Find Top Twins (excluding same email OR same handle)
    const { data: rawMatches } = await supabase.rpc('match_profiles', {
      query_embedding: embedding,
      match_count: 6,
      exclude_email: cleanEmail,
      exclude_handle: socialHandle,
    });

    // Hydrate new profile fields while existing match_profiles RPCs are being upgraded.
    const matchHandles = [...new Set((rawMatches || []).map((match) => match.social_handle).filter(Boolean))];
    let profilesByHandle = new Map();
    if (matchHandles.length) {
      const { data: matchedProfiles, error: matchedProfilesError } = await supabase
        .from('profiles')
        .select('id, email, social_handle, image_url, image_urls, screenshots_meta, extracted_artists, age, gender, star_sign')
        .in('social_handle', matchHandles);
      if (matchedProfilesError) throw matchedProfilesError;
      profilesByHandle = new Map((matchedProfiles || []).map((profile) => [profile.social_handle, profile]));
    }
    const hydratedMatches = (rawMatches || []).map((match) => {
      const profile = profilesByHandle.get(match.social_handle);
      return profile ? { ...match, ...profile, similarity: match.similarity } : match;
    });

    // 6. Calculate exact shared artists & strict match % (hide weak matches < 25%)
    const myArtistSets = [combinedArtists, ...screenshotsMeta.map((screenshot) => screenshot.artists || [])]
      .map((artists) => uniqueStrings(artists).map((artist) => artist.toLowerCase()));
    const matches = hydratedMatches
      .map((m) => {
        const matchingArtists = (artists, myLower) => (Array.isArray(artists) ? artists : []).filter((a) =>
          myLower.some(
            (mine) =>
              typeof a === 'string' && (
                mine === a.toLowerCase() ||
                mine.includes(a.toLowerCase()) ||
                a.toLowerCase().includes(mine)
              )
          )
        );
        const theirArtists = Array.isArray(m.extracted_artists) ? m.extracted_artists : [];
        const shared = myArtistSets
          .map((myLower) => uniqueStrings(matchingArtists(theirArtists, myLower)))
          .sort((a, b) => b.length - a.length)[0] || [];
        const screenshotCandidates = Array.isArray(m.screenshots_meta) && m.screenshots_meta.length
          ? m.screenshots_meta
          : [{ url: m.image_url, artists: theirArtists }];
        const bestScreenshot = screenshotCandidates.reduce((best, screenshot) => {
          const overlap = Math.max(...myArtistSets.map((myLower) => matchingArtists(screenshot && screenshot.artists, myLower).length));
          return overlap > best.overlap ? { screenshot, overlap } : best;
        }, { screenshot: screenshotCandidates[0], overlap: -1 });
        const bestImageUrl = bestScreenshot.screenshot && bestScreenshot.screenshot.url
          ? bestScreenshot.screenshot.url
          : m.image_url;
        const orderedImageUrls = uniqueStrings([
          bestImageUrl,
          ...(Array.isArray(m.image_urls) ? m.image_urls : []),
          ...screenshotCandidates.map((screenshot) => screenshot && screenshot.url),
          m.image_url,
        ]);

        // Strict scaling: baseline cosine ~0.65 -> 1%, identical -> 100%
        const scaledBase = Math.max(0, (m.similarity - 0.65) / 0.30);
        const exactBonus = shared.length * 0.15;
        const uncappedScore = Math.min(0.99, Math.max(0.01, scaledBase * 0.70 + exactBonus));
        const finalScore = shared.length === 0 ? Math.min(0.18, uncappedScore) : uncappedScore;

        return {
          ...m,
          similarity: finalScore,
          shared_artists: shared,
          best_image_url: bestImageUrl,
          ordered_image_urls: orderedImageUrls,
        };
      })
      .filter((m) => m.similarity >= 0.25) // Hide weak/unrelated matches completely
      .sort((a, b) => b.similarity - a.similarity);

    // 7. Replace an old profile with the merged profile details.
    await supabase.from('profiles').delete().eq('email', cleanEmail);
    await supabase.from('profiles').delete().eq('social_handle', socialHandle);
    const { data: currentProfile, error: insertError } = await supabase.from('profiles').insert({
      email: cleanEmail,
      social_handle: socialHandle,
      image_url: publicUrl,
      image_urls: mergedImageUrls,
      screenshots_meta: screenshotsMeta,
      extracted_artists: combinedArtists,
      embedding,
      age: cleanAge,
      gender: cleanGender || null,
      star_sign: cleanStarSign || null,
    }).select('id, email').single();
    if (insertError) throw insertError;

    if (!isSeedEmail(cleanEmail) && currentProfile) {
      for (const match of matches.filter((item) => item.similarity >= 0.65 && !isSeedEmail(item.email) && item.email && item.id)) {
        const pct = Math.round(match.similarity * 100);
        await Promise.all([
          sendTeaserEmail({ to: match.email, subject: `🔥 Someone matched ${pct}% with your Spotify Wrapped on Yotwin!`, buttonText: 'Reveal Your Match →', href: `${appUrl}/?email=${encodeURIComponent(match.email)}&highlightMatch=${encodeURIComponent(currentProfile.id)}` }),
          sendTeaserEmail({ to: cleanEmail, subject: `🔥 You matched ${pct}% with a Spotify Twin on Yotwin!`, buttonText: 'View Your Match →', href: `${appUrl}/?email=${encodeURIComponent(cleanEmail)}&highlightMatch=${encodeURIComponent(match.id)}` }),
        ]);
      }
    }

    res.json({ success: true, yourImageUrls: mergedImageUrls, matches });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Server error' });
  }
});

app.get('/api/my-matches', async (req, res) => {
  try {
    const email = String(req.query.email || '').trim().toLowerCase();
    const socialHandle = String(req.query.socialHandle || '').trim();
    const [byEmail, byHandle] = await Promise.all([
      email ? supabase.from('profiles').select('*').eq('email', email).limit(1) : Promise.resolve({ data: [] }),
      socialHandle ? supabase.from('profiles').select('*').eq('social_handle', socialHandle).limit(1) : Promise.resolve({ data: [] }),
    ]);
    const profile = (byEmail.data || [])[0] || (byHandle.data || [])[0];
    if (!profile) return res.status(404).json({ error: 'Profile not found.' });
    const { data: rawMatches, error } = await supabase.rpc('match_profiles', { query_embedding: profile.embedding, match_count: 12, exclude_email: profile.email, exclude_handle: profile.social_handle });
    if (error) throw error;
    const matchHandles = [...new Set((rawMatches || []).map((match) => match.social_handle).filter(Boolean))];
    const { data: matchProfiles, error: matchProfilesError } = matchHandles.length
      ? await supabase.from('profiles').select('id, email, social_handle, image_url, image_urls, extracted_artists, age, gender, star_sign').in('social_handle', matchHandles)
      : { data: [], error: null };
    if (matchProfilesError) throw matchProfilesError;
    const profilesByHandle = new Map((matchProfiles || []).map((item) => [item.social_handle, item]));
    const ownSets = [profile.extracted_artists || [], ...(profile.screenshots_meta || []).map((s) => s.artists || [])].map((artists) => artists.map((artist) => String(artist).toLowerCase()));
    const matches = (rawMatches || []).map((rawMatch) => {
      const match = { ...rawMatch, ...(profilesByHandle.get(rawMatch.social_handle) || {}) };
      const artists = Array.isArray(match.extracted_artists) ? match.extracted_artists : [];
      const shared = ownSets.map((set) => artists.filter((artist) => set.some((mine) => mine === String(artist).toLowerCase() || mine.includes(String(artist).toLowerCase()) || String(artist).toLowerCase().includes(mine)))).sort((a, b) => b.length - a.length)[0] || [];
      const base = Math.max(0, (Number(match.similarity) - 0.65) / 0.30);
      const score = Math.min(0.99, Math.max(0.01, base * 0.70 + shared.length * 0.15));
      return { ...match, shared_artists: shared, similarity: shared.length ? score : Math.min(0.18, score) };
    }).filter((match) => match.similarity >= 0.25).sort((a, b) => b.similarity - a.similarity);
    res.json({ matches });
  } catch (error) { res.status(500).json({ error: error.message || 'Unable to load matches.' }); }
});

app.get('/api/twin-cards', async (_req, res) => {
  const { data, error } = await supabase.from('twin_cards').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const cards = (data || []).sort((a, b) => {
    const seedDifference = Number(isSeedEmail(a.email)) - Number(isSeedEmail(b.email));
    if (seedDifference) return seedDifference;
    return new Date(b.created_at || 0) - new Date(a.created_at || 0);
  });
  res.json({ cards });
});

app.post('/api/twin-cards', async (req, res) => {
  try {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const platform = String(body.platform || '').trim();
    const socialHandle = formatSocialHandle(platform, body.socialId);
    const starSign = String(body.twinStarSign || '').trim();
    const age = body.twinAge === '' || body.twinAge === undefined ? null : Number(body.twinAge);
    const artists = Array.isArray(body.artistsInCommon) ? body.artistsInCommon : String(body.artistsInCommon || '').split(',');
    const cleanArtists = [...new Map(artists.map((item) => String(item).trim()).filter(Boolean).map((item) => [item.toLowerCase(), item])).values()].slice(0, 16);
    const location = String(body.twinLocation || '').trim();
    if (!isValidGmail(email)) {
      return res.status(400).json({ error: 'Please use a valid @gmail.com address' });
    }
    if (!email || !socialHandle || !location || !starSign || !STAR_SIGNS.includes(starSign) || !Number.isInteger(age) || age < 13 || age > 99 || !cleanArtists.length) {
      return res.status(400).json({ error: 'Location, age, star sign, at least one artist, social handle, and email are required.' });
    }
    await supabase.from('twin_cards').delete().eq('email', email);
    await supabase.from('twin_cards').delete().eq('social_handle', socialHandle);
    const { data, error } = await supabase.from('twin_cards').insert({
      email,
      social_handle: socialHandle,
      twin_location: location.slice(0, 100),
      twin_age: age,
      twin_sign: starSign || null,
      usually_listens: String(body.usuallyListens || '').trim().slice(0, 60),
      joined_date: String(body.joinedDate || '').trim().slice(0, 60),
      song_suggested: String(body.songSuggested || '').trim().slice(0, 120),
      artists_in_common: cleanArtists,
      custom_note: String(body.customNote || '').trim().slice(0, 1000),
    }).select().single();
    if (error) throw error;
    if (!isSeedEmail(email)) {
      const { data: existingCards, error: existingCardsError } = await supabase.from('twin_cards').select('*');
      if (!existingCardsError) {
        const newArtists = new Set((data.artists_in_common || []).map((artist) => String(artist).toLowerCase()));
        const match = (existingCards || []).find((card) => {
          if (card.id === data.id || isSeedEmail(card.email) || card.email === data.email) return false;
          const sharedArtist = (card.artists_in_common || []).some((artist) => newArtists.has(String(artist).toLowerCase()));
          const sameSign = data.twin_sign && card.twin_sign && data.twin_sign === card.twin_sign;
          const sameLocation = data.twin_location && card.twin_location && data.twin_location.toLowerCase() === card.twin_location.toLowerCase();
          return sameSign && (sharedArtist || sameLocation);
        });
        if (match) {
          await Promise.all([
            sendTeaserEmail({ to: data.email, subject: '🔥 You have a Missing Twin match on Yotwin!', buttonText: 'See Your Twin Match →', href: `${appUrl}/?view=cards&highlightCard=${encodeURIComponent(match.id)}` }),
            sendTeaserEmail({ to: match.email, subject: '🔥 You have a Missing Twin match on Yotwin!', buttonText: 'See Your Twin Match →', href: `${appUrl}/?view=cards&highlightCard=${encodeURIComponent(data.id)}` }),
          ]);
        }
      }
    }
    res.status(201).json({ card: data });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Unable to create card.' });
  }
});

app.delete('/api/twin-cards/:id', async (req, res) => {
  const { email, socialHandle } = req.body || {};
  const { data: card, error: findError } = await supabase.from('twin_cards').select('email, social_handle').eq('id', req.params.id).single();
  if (findError || !card) return res.status(404).json({ error: 'Card not found.' });
  if (card.email !== String(email || '').trim().toLowerCase() && card.social_handle !== String(socialHandle || '').trim()) {
    return res.status(403).json({ error: 'You can only delete your own card.' });
  }
  const { error } = await supabase.from('twin_cards').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Running on http://localhost:${PORT}`));
