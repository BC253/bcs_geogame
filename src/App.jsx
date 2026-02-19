import { useEffect, useMemo, useRef, useState } from "react";
import { geoNaturalEarth1, geoPath, geoArea, geoCentroid, geoBounds } from "d3-geo";
import { feature } from "topojson-client";
import { createClient } from "@supabase/supabase-js";

// 10m 边界
import topo10 from "world-atlas/countries-10m.json";

import isoCountries from "i18n-iso-countries";
import zhLocale from "i18n-iso-countries/langs/zh.json";
isoCountries.registerLocale(zhLocale);

/** =================== Supabase client =================== */
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

/** =================== 配置 =================== */
// 画布尺寸
const MAIN_W = 720;
const MAIN_H = 480;

const INSET_W = 280;
const INSET_H = 200;

// 判断“小国”：主图渲染后 bbox 像素大小
const MICRO_PX_W = 70;
const MICRO_PX_H = 70;

// 背景国家：最近 TopK（微型国更多背景点，避免太空旷）
const BG_NEAREST_MICRO = 120;
const BG_NEAREST_NORMAL = 80;

// 配色
const COLORS = {
  bg: "#faf8f4",
  panelBg: "#ffffff",
  neighborFill: "#ece7df",
  neighborStroke: "#c8c2b8",
  targetFill: "#2d6cdf",
  targetStroke: "#1f4ea5",
  insetBg: "#ffffff",
  insetBorder: "#ddd",
  text: "#1f1f1f",
  subText: "#555",
};

// 仅保留这些“小国/地区”作为题目（你要求的 + 新加坡）
const ALLOWED_SMALL_COUNTRIES = new Set([
  "344", // 中国香港
  "446", // 中国澳门
  "158", // 中国台湾
  "336", // 梵蒂冈
  "674", // 圣马力诺
  "492", // 摩纳哥
  "438", // 列支敦士登
  "020", // 安道尔
  "702", // 新加坡
]);

// 强制只显示“本土最大块”的国家（不显示海外领土）
const FORCE_MAINLAND_ONLY = new Set([
  "250", // 法国
  "840", // 美国
  // 你后续想加：英国(826)、荷兰(528)、丹麦(208) 等也可以加
]);

/** ========= 中文名兜底 ========= */
const ZH_OVERRIDES_BY_NUM = {
  "344": "中国香港",
  "446": "中国澳门",
  "158": "中国台湾",
  "336": "梵蒂冈",
  "674": "圣马力诺",
  "492": "摩纳哥",
  "438": "列支敦士登",
  "020": "安道尔",
  "702": "新加坡",
};

function idToZhName(id) {
  const num = String(id).padStart(3, "0");
  if (ZH_OVERRIDES_BY_NUM[num]) return ZH_OVERRIDES_BY_NUM[num];

  const a3 = isoCountries.numericToAlpha3(num);
  if (!a3) return null;
  const zh = isoCountries.getName(a3, "zh");
  return zh || null;
}

function isAllowedSmallCountry(id) {
  const num = String(id).padStart(3, "0");
  return ALLOWED_SMALL_COUNTRIES.has(num);
}

/** =================== 大洲判断（用于分区题库） =================== */
function getContinentForFeature(f) {
  const mainland = alwaysKeepLargestPiece(f);   // ✅关键：用最大块来算 bounds/center
  const bounds = geoBounds(mainland);
  const [[minLon, minLat], [maxLon, maxLat]] = bounds;
  const centerLon = (minLon + maxLon) / 2;
  const centerLat = (minLat + maxLat) / 2;

  const num = String(f.id).padStart(3, "0");

  // 俄罗斯强制归亚洲（你之前需求）
  if (num === "643") return "asia";

  // 欧洲
  if (centerLon >= -10 && centerLon <= 40 && centerLat >= 35 && centerLat <= 72) return "europe";

  // 非洲（中东归亚洲）
  if (centerLon >= -20 && centerLon <= 52 && centerLat >= -36 && centerLat <= 38) {
    if (centerLat >= 12 && centerLon >= 34) return "asia";
    return "africa";
  }

  // 亚洲
  if (centerLon >= 25 && centerLon <= 180 && centerLat >= -12 && centerLat <= 80) return "asia";

  // 大洋洲（澳新 + 太平洋）
  if (centerLon >= 110 && centerLon <= 180 && centerLat >= -48 && centerLat <= -8) return "oceania";
  if (centerLon >= -180 && centerLon <= -135 && centerLat >= -48 && centerLat <= 0) return "oceania";

  // 美洲
  if (centerLon >= -170 && centerLon <= -34 && centerLat >= -56 && centerLat <= 75) return "americas";

  // 兜底
  if (centerLat >= 35) return "europe";
  if (centerLon < 0) return "americas";
  return "asia";
}

function getCountriesInSameContinent(target, allCountries) {
  const targetContinent = getContinentForFeature(target);
  let same = allCountries.filter((c) => getContinentForFeature(c) === targetContinent);

  // 大洋洲：避免南极附近
  if (targetContinent === "oceania") {
    same = same.filter((c) => {
      const [[, minLat], [, maxLat]] = geoBounds(c);
      const centerLat = (minLat + maxLat) / 2;
      return centerLat > -48;
    });
  }

  // 亚洲：目标不是俄罗斯时，过滤掉俄罗斯（避免背景太大）
  const targetNum = String(target.id).padStart(3, "0");
  if (targetContinent === "asia" && targetNum !== "643") {
    same = same.filter((c) => String(c.id).padStart(3, "0") !== "643");
  }

  return same;
}

/** =================== 几何清洗：只保留本土最大块 =================== */
function keepLargestPolygon(featureObj) {
  const g = featureObj.geometry;
  if (!g) return featureObj;
  if (g.type === "Polygon") return featureObj;
  if (g.type !== "MultiPolygon") return featureObj;

  const pieces = g.coordinates.map((coords) => ({
    f: { ...featureObj, geometry: { type: "Polygon", coordinates: coords } },
    area: 0,
  }));
  for (const p of pieces) p.area = geoArea(p.f);
  pieces.sort((a, b) => b.area - a.area);
  return pieces[0]?.f || featureObj;
}

function alwaysKeepLargestPiece(featureObj) {
  const g = featureObj.geometry;
  if (!g) return featureObj;
  if (g.type === "Polygon") return featureObj;
  if (g.type !== "MultiPolygon") return featureObj;

  const pieces = g.coordinates.map((coords) => ({
    f: { ...featureObj, geometry: { type: "Polygon", coordinates: coords } },
    area: 0,
  }));
  for (const p of pieces) p.area = geoArea(p.f);
  pieces.sort((a, b) => b.area - a.area);
  return pieces[0].f;
}

function normalizeCountryGeometry(f) {
  const num = String(f.id).padStart(3, "0");

  // 强制主领地国家：永远只留最大块
  if (FORCE_MAINLAND_ONLY.has(num)) return keepLargestPolygon(f);

  // 其他国家：保持原样（不乱裁，避免群岛国被砍）
  return f;
}

// 太小国家过滤：只保留你允许的小国 + 正常国家
function isTooSmall(f) {
  const num = String(f.id).padStart(3, "0");

  // 过滤南极洲
  if (num === "010") return true;

  // 允许的小国不过滤
  if (isAllowedSmallCountry(num)) return false;

  // 面积阈值（相对阈值，约等于“很小的岛国”）
  const area = geoArea(f);
  return area < 0.00003;
}

/** =================== 几何/随机工具 =================== */
function makeFeatureCollection(features) {
  return { type: "FeatureCollection", features };
}

function pickRandom(arr, n) {
  const copy = [...arr];
  const out = [];
  while (out.length < n && copy.length) {
    const idx = Math.floor(Math.random() * copy.length);
    out.push(copy.splice(idx, 1)[0]);
  }
  return out;
}

function bboxOfFeatureByPath(f, pathGen) {
  const [[x0, y0], [x1, y1]] = pathGen.bounds(f);
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

function isMicroByPixel(target, pathGen) {
  const b = bboxOfFeatureByPath(target, pathGen);
  return b.w < MICRO_PX_W || b.h < MICRO_PX_H;
}

/**
 * ✅ 关键修复：经度 wrap（避免 180° 附近算距离/fit 崩）
 */
function wrapLon(lon) {
  // normalize to [-180, 180)
  let x = ((lon + 180) % 360 + 360) % 360 - 180;
  // handle -180 edge to keep stable
  if (x === -180) x = 180;
  return x;
}
function lonDiff(aLon, bLon) {
  // shortest diff in degrees in [-180,180)
  return wrapLon(aLon - bLon);
}
function centroidOf(f) {
  const [lon, lat] = geoCentroid(f);
  return { lon: wrapLon(lon), lat };
}
function sqDist(a, b) {
  const dx = lonDiff(a.lon, b.lon);
  const dy = a.lat - b.lat;
  return dx * dx + dy * dy;
}
function pickNearestCountries(target, all, limit = 80) {
  const tc = centroidOf(target);
  return all
    .filter((f) => f.id !== target.id)
    .map((f) => ({ f, d: sqDist(tc, centroidOf(f)) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.f);
}

/** =================== Supabase 数据：leaderboard =================== */
const REGIONS = [
  { key: "world", label: "全世界" },
  { key: "asia", label: "亚洲" },
  { key: "europe", label: "欧洲" },
  { key: "africa", label: "非洲" },
  { key: "americas", label: "美洲" },
  { key: "oceania", label: "大洋洲" },
];

async function upsertProfile(userId, username) {
  const { error } = await supabase.from("profiles").upsert({ id: userId, username });
  if (error) throw error;
}

async function submitScore({ userId, username, region, score }) {
  const { error } = await supabase.from("scores").insert({ user_id: userId, username, region, score });
  if (error) throw error;
}

async function fetchTopScores(region, limit = 20) {
  const { data, error } = await supabase
    .from("scores")
    .select("id, username, region, score, created_at")
    .eq("region", region)
    .order("score", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw error;
  return data || [];
}

/** =================== Auth：用户名+密码（内部用 pseudo email） =================== */
function usernameToEmail(username) {
  // 你也可以换成真实邮箱注册；这里为了“用户名登录”用伪邮箱
  return `${username.toLowerCase().replace(/\s+/g, "_")}@geoquiz.local`;
}

/** =================== UI 小组件 =================== */
function Card({ children, style }) {
  return (
    <div
      style={{
        background: COLORS.panelBg,
        border: "1px solid #eee",
        borderRadius: 14,
        padding: 16,
        ...style,
      }}
    >
      {children}
    </div>
  );
}
function Label({ children }) {
  return (
    <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6, color: "#333" }}>
      {children}
    </div>
  );
}
function Input(props) {
  return (
    <input
      {...props}
      style={{
        width: "100%",
        padding: "12px 12px",
        borderRadius: 12,
        border: "1px solid #ddd",
        outline: "none",
        fontSize: 15,
        ...props.style,
      }}
    />
  );
}
function PrimaryButton({ children, ...props }) {
  return (
    <button
      {...props}
      style={{
        padding: "12px 14px",
        borderRadius: 12,
        border: "1px solid #1f4ea5",
        cursor: "pointer",
        background: COLORS.targetFill,
        color: "white",
        fontSize: 15,
        ...props.style,
      }}
    >
      {children}
    </button>
  );
}
function GhostButton({ children, ...props }) {
  return (
    <button
      {...props}
      style={{
        padding: "12px 14px",
        borderRadius: 12,
        border: "1px solid #ddd",
        cursor: "pointer",
        background: "white",
        fontSize: 15,
        ...props.style,
      }}
    >
      {children}
    </button>
  );
}
function formatTime(ts) {
  try {
    const d = new Date(ts);
    return d.toLocaleString();
  } catch {
    return ts;
  }
}

/** =================== 入口 App =================== */
export default function App() {
  const [authed, setAuthed] = useState(null); // {user, username}
  const [screen, setScreen] = useState("auth"); // auth | region | quiz | leaderboard
  const [region, setRegion] = useState("world");
  const [lastQuizScore, setLastQuizScore] = useState(null);

  const user = authed?.user;
  const username = authed?.username;

  useEffect(() => {
    if (user && username) setScreen("region");
  }, [user, username]);

  return (
    <div style={{ padding: 24, fontFamily: "system-ui, sans-serif", background: COLORS.bg, minHeight: "100vh" }}>
      {screen === "auth" ? (
        <AuthGate
          onAuthed={({ user, username }) => {
            setAuthed({ user, username });
            setScreen("region");
          }}
        />
      ) : screen === "region" ? (
        <RegionSelect
          username={username}
          onStart={(r) => {
            setRegion(r);
            setLastQuizScore(null);
            setScreen("quiz");
          }}
          onLeaderboard={(r) => {
            setRegion(r);
            setScreen("leaderboard");
          }}
          lastQuizScore={lastQuizScore}
          onLogout={async () => {
            await supabase.auth.signOut();
            setAuthed(null);
            setScreen("auth");
          }}
        />
      ) : screen === "leaderboard" ? (
        <Leaderboard
          region={region}
          onBack={() => setScreen("region")}
        />
      ) : (
        <Quiz
          region={region}
          username={username}
          userId={user?.id}
          onExitToRegionSelect={(score) => {
            setLastQuizScore(score);
            setScreen("region");
          }}
        />
      )}
    </div>
  );
}

/** =================== Auth UI =================== */
function AuthGate({ onAuthed }) {
  const [mode, setMode] = useState("login"); // login | signup
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  async function doSignup() {
    setErr("");
    const u = username.trim();
    if (!u) return setErr("请输入用户名");
    if (!password || password.length < 6) return setErr("密码至少 6 位");
    if (password !== password2) return setErr("两次密码不一致");

    setLoading(true);
    try {
      const email = usernameToEmail(u);
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: { data: { username: u } },
      });
      if (error) throw error;

      const user = data?.user;
      if (!user) {
        throw new Error("注册成功但需要邮箱确认才能登录。请在 Supabase 里关闭 Email Confirm，或者改成输入真实邮箱。");
      }

      await upsertProfile(user.id, u);
      onAuthed({ user, username: u, session: data?.session });
    } catch (e) {
      setErr(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }

 async function doLogin() {
  setErr("");
  const u = username.trim();
  if (!u) return setErr("请输入用户名");
  if (!password) return setErr("请输入密码");

  setLoading(true);
  try {
    const email = usernameToEmail(u);
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;

    // ✅ 登录后只读取 profile（可选）
    const { data: profile, error: pErr } = await supabase
      .from("profiles")
      .select("username")
      .eq("id", data.user.id)
      .single();

    // 如果 profile 没有，也不要把它当成登录失败
    // 这里用你输入的 u 兜底即可
    const finalUsername = profile?.username || u;

    onAuthed({ user: data.user, username: finalUsername, session: data.session });
  } catch (e) {
    setErr(e?.message || String(e));
  } finally {
    setLoading(false);
  }
}


  return (
    <div style={{ maxWidth: 860, margin: "0 auto" }}>
      <h2 style={{ margin: 0, color: COLORS.text }}>地理轮廓猜国家</h2>
      <p style={{ marginTop: 8, color: COLORS.subText }}>先注册/登录 → 选择大区 → 10 题计分 → 分区排行榜。</p>

      <Card style={{ maxWidth: 420 }}>
        <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
          <GhostButton onClick={() => setMode("login")} style={{ flex: 1, opacity: mode === "login" ? 1 : 0.6 }}>
            登录
          </GhostButton>
          <GhostButton onClick={() => setMode("signup")} style={{ flex: 1, opacity: mode === "signup" ? 1 : 0.6 }}>
            注册
          </GhostButton>
        </div>

        <Label>用户名</Label>
        <Input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="例如: bc" />

        <div style={{ height: 12 }} />
        <Label>密码</Label>
        <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="至少 6 位" />

        {mode === "signup" ? (
          <>
            <div style={{ height: 12 }} />
            <Label>确认密码</Label>
            <Input type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} placeholder="再次输入密码" />
          </>
        ) : null}

        {err ? <div style={{ marginTop: 12, color: "#b42318", fontSize: 13 }}>{err}</div> : null}

        <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
          {mode === "signup" ? (
            <PrimaryButton onClick={doSignup} disabled={loading} style={{ flex: 1, opacity: loading ? 0.7 : 1 }}>
              {loading ? "注册中…" : "注册并进入"}
            </PrimaryButton>
          ) : (
            <PrimaryButton onClick={doLogin} disabled={loading} style={{ flex: 1, opacity: loading ? 0.7 : 1 }}>
              {loading ? "登录中…" : "登录"}
            </PrimaryButton>
          )}
        </div>

        <div style={{ marginTop: 12, fontSize: 12, color: "#666" }}>
          说明：因为关闭了邮箱验证，请记住自己的账号密码，如果忘记请联系BC。
        </div>
      </Card>
    </div>
  );
}

/** =================== Region Select =================== */
function RegionSelect({ username, onStart, onLeaderboard, lastQuizScore, onLogout }) {
  return (
    <div style={{ maxWidth: 860, margin: "0 auto" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <h2 style={{ margin: 0, color: COLORS.text }}>选择大区</h2>
        <div style={{ marginLeft: "auto", fontSize: 13, color: "#666" }}>玩家：{username}</div>
        <GhostButton onClick={onLogout}>退出登录</GhostButton>
      </div>

      {lastQuizScore !== null ? (
        <div style={{ marginTop: 10, color: "#1f4ea5", fontWeight: 700 }}>上局得分：{lastQuizScore}</div>
      ) : null}

      <Card style={{ marginTop: 12 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
          {REGIONS.map((r) => (
            <div key={r.key} style={{ border: "1px solid #eee", borderRadius: 14, padding: 14 }}>
              <div style={{ fontSize: 16, fontWeight: 800 }}>{r.label}</div>
              <div style={{ marginTop: 12, display: "flex", gap: 10 }}>
                <PrimaryButton onClick={() => onStart(r.key)} style={{ flex: 1 }}>
                  开始 10 题
                </PrimaryButton>
                <GhostButton onClick={() => onLeaderboard(r.key)} style={{ flex: 1 }}>
                  排行榜
                </GhostButton>
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

/** =================== Leaderboard =================== */
function Leaderboard({ region, onBack }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr("");
    fetchTopScores(region, 20)
      .then((data) => {
        if (!alive) return;
        setRows(data);
      })
      .catch((e) => {
        if (!alive) return;
        setErr(e?.message || String(e));
      })
      .finally(() => {
        if (!alive) return;
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [region]);

  const label = REGIONS.find((r) => r.key === region)?.label || region;

  return (
    <div style={{ maxWidth: 860, margin: "0 auto" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <h2 style={{ margin: 0, color: COLORS.text }}>{label} 排行榜</h2>
        <GhostButton onClick={onBack} style={{ marginLeft: "auto" }}>
          返回
        </GhostButton>
      </div>

      <Card style={{ marginTop: 12 }}>
        {loading ? (
          <div>加载中…</div>
        ) : err ? (
          <div style={{ color: "#b42318" }}>{err}</div>
        ) : rows.length === 0 ? (
          <div style={{ color: "#666" }}>暂无成绩</div>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {rows.map((r, idx) => (
              <div
                key={r.id}
                style={{
                  display: "grid",
                  gridTemplateColumns: "60px 1fr 80px 220px",
                  gap: 10,
                  alignItems: "center",
                  padding: "10px 12px",
                  border: "1px solid #eee",
                  borderRadius: 12,
                }}
              >
                <div style={{ fontWeight: 800 }}>{idx + 1}</div>
                <div style={{ fontWeight: 700 }}>{r.username}</div>
                <div style={{ fontWeight: 800 }}>{r.score}</div>
                <div style={{ fontSize: 12, color: "#666" }}>{formatTime(r.created_at)}</div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

/** =================== Quiz =================== */
function Quiz({ region, username, userId, onExitToRegionSelect }) {
  /** ====== 题库（主领地过滤 + 中文名） ====== */
  const countries10 = useMemo(() => {
    const fc = feature(topo10, topo10.objects.countries);

    return fc.features
      .map(normalizeCountryGeometry)
      .map((f) => {
        const zh = idToZhName(f.id);
        return zh ? { ...f, properties: { ...(f.properties || {}), zhName: zh } } : null;
      })
      .filter(Boolean)
      .filter((f) => !isTooSmall(f));
  }, []);

  const countriesMainland10 = useMemo(() => {
    return countries10.map(alwaysKeepLargestPiece);
  }, [countries10]);

  /** ====== 原始数据 map（用于 inset 更细显示） ====== */
  const countries10RawMap = useMemo(() => {
    const fc = feature(topo10, topo10.objects.countries);
    const mp = new Map();
    for (const f of fc.features) {
      const zh = idToZhName(f.id);
      if (zh) {
        mp.set(String(f.id), { ...f, properties: { ...(f.properties || {}), zhName: zh } });
      }
    }
    return mp;
  }, []);

  const questionBank = useMemo(() => {
    if (region === "world") return countries10;
    return countries10.filter((f) => getContinentForFeature(f) === region);
  }, [countries10, region]);

  const [target, setTarget] = useState(null);
  const [options, setOptions] = useState([]);
  const [msg, setMsg] = useState("");

  const [qIndex, setQIndex] = useState(0);
  const [score, setScore] = useState(0);
  const [answered, setAnswered] = useState(false);
  const [finished, setFinished] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState("");

  const lastCorrectRef = useRef(false);

  function newQuestion() {
    if (!questionBank.length) return;
    const [t] = pickRandom(questionBank, 1);
    const distractors = pickRandom(questionBank.filter((c) => c !== t), 3);
    const shuffled = pickRandom([t, ...distractors], 4);

    setTarget(t);
    setOptions(shuffled);
    setMsg("");
    setAnswered(false);
    lastCorrectRef.current = false;
  }

  useEffect(() => {
    // 每次进入 Quiz 或切换 region 重新开始
    setQIndex(0);
    setScore(0);
    setAnswered(false);
    setFinished(false);
    setSubmitting(false);
    setSubmitErr("");
    if (questionBank.length) newQuestion();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [questionBank.length, region]);

  // ✅ 关键修复：baseProjection 也旋转到 targetLon（避免像素 bbox / micro 判定也被 dateline 影响）
  const baseProjection = useMemo(() => {
    const lon = target ? geoCentroid(target)[0] : 0;
    return geoNaturalEarth1().rotate([-lon, 0]).fitSize([MAIN_W, MAIN_H], target || { type: "Sphere" });
  }, [target]);
  const basePath = useMemo(() => geoPath(baseProjection), [baseProjection]);

  const isMicro = useMemo(() => {
    if (!target) return false;
    return isMicroByPixel(target, basePath);
  }, [target, basePath]);

  // 背景国家：同洲 + 最近 TopK
  const continentCountries = useMemo(() => {
    if (!target) return [];
    const allInContinent = getCountriesInSameContinent(
      alwaysKeepLargestPiece(target),
      countriesMainland10
    ).filter(c => c.id !== target.id);
    const limit = isMicro ? BG_NEAREST_MICRO : BG_NEAREST_NORMAL;
    return pickNearestCountries(target, allInContinent, limit);
  }, [target, countriesMainland10, isMicro]);

  // 主图缩放：稳定版 —— 永远 fit 到（目标 + 背景集合）
  const mainFitGeo = useMemo(() => {
    if (!target) return { type: "Sphere" };
    return makeFeatureCollection([target, ...continentCountries]);
  }, [target, continentCountries]);

  // ✅ 关键修复：主图投影 rotate 到 targetLon，避免大洋洲跨 180° 导致 fit 崩
  const mainProjection = useMemo(() => {
    const lon = target ? geoCentroid(target)[0] : 0;
    return geoNaturalEarth1().rotate([-lon, 0]).fitSize([MAIN_W, MAIN_H], mainFitGeo);
  }, [mainFitGeo, target]);

  const mainPath = useMemo(() => geoPath(mainProjection), [mainProjection]);

  // inset：用原始（未 normalize），但只显示最大块
  const target10ForInset = useMemo(() => {
    if (!target) return null;
    const raw = countries10RawMap.get(String(target.id));
    if (!raw) return target;
    return keepLargestPolygon(raw);
  }, [target, countries10RawMap]);

  // ✅ inset 也 rotate 到目标经度，避免某些国家（跨经线）inset 也怪
  const insetProjection = useMemo(() => {
    const lon = target10ForInset ? geoCentroid(target10ForInset)[0] : 0;
    return geoNaturalEarth1().rotate([-lon, 0]).fitSize([INSET_W, INSET_H], target10ForInset || { type: "Sphere" });
  }, [target10ForInset]);

  const insetPath = useMemo(() => geoPath(insetProjection), [insetProjection]);

  // inset 位置：放到不遮挡目标的角落
  const insetPosition = useMemo(() => {
    if (!target || !mainPath) return { right: 14, top: 14 };
    const [[x0, y0], [x1, y1]] = mainPath.bounds(target);
    const centerX = (x0 + x1) / 2;
    const centerY = (y0 + y1) / 2;

    const isLeft = centerX < MAIN_W / 2;
    const isTop = centerY < MAIN_H / 2;

    if (isLeft && isTop) return { right: 14, bottom: 14 };
    if (!isLeft && isTop) return { left: 14, bottom: 14 };
    if (isLeft && !isTop) return { right: 14, top: 14 };
    return { left: 14, top: 14 };
  }, [target, mainPath]);

  if (!target) return <div style={{ padding: 24 }}>Loading…</div>;

  const targetName = target.properties?.zhName || idToZhName(target.id) || String(target.id);

  function choose(opt) {
    if (answered) return;
    const ok = String(opt.id) === String(target.id);
    setAnswered(true);

    if (ok) {
      setMsg("✅ 对了！");
      setScore((s) => s + 1);
      lastCorrectRef.current = true;
    } else {
      setMsg(`❌ 不对。正确答案是：${targetName}`);
      lastCorrectRef.current = false;
    }
  }

  function baiduSearch() {
    const q = encodeURIComponent(`${targetName} 国家 位置 地图`);
    window.open(`https://www.baidu.com/s?wd=${q}`, "_blank");
  }

  async function nextOrFinish() {
    if (!answered) return;

    const nextIdx = qIndex + 1;
    if (nextIdx >= 10) {
      setFinished(true);

      // 提交成绩
      setSubmitting(true);
      setSubmitErr("");
      try {
        await submitScore({ userId, username, region, score: lastCorrectRef.current ? score + 1 : score });
      } catch (e) {
        setSubmitErr(e?.message || String(e));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setQIndex(nextIdx);
    newQuestion();
  }

  const label = REGIONS.find((r) => r.key === region)?.label || region;

  return (
    <div style={{ display: "grid", gap: 16, maxWidth: 860, margin: "0 auto" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <h2 style={{ margin: 0, color: COLORS.text }}>看轮廓猜国家（{label}）</h2>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ fontSize: 13, color: "#666" }}>
            玩家：<b>{username}</b> ｜ 题目：{qIndex + 1}/10 ｜ 分数：{score}
          </div>
          <GhostButton onClick={() => onExitToRegionSelect(score)}>退出</GhostButton>
        </div>
      </div>

      <div style={{ color: COLORS.subText, marginTop: -8 }}>
        主图：目标所在大洲的最近背景国家（更稳） ｜ 放大镜：10m 边界（只显示本土最大块）。
      </div>

      <div style={{ position: "relative" }}>
        <svg
          width={MAIN_W}
          height={MAIN_H}
          style={{
            border: "1px solid #ddd",
            borderRadius: 14,
            background: COLORS.panelBg,
            display: "block",
          }}
        >
          {/* 背景国家 */}
          {continentCountries.map((f) => (
            <path
              key={`n-${String(f.id)}`}
              d={mainPath(f)}
              fill={COLORS.neighborFill}
              stroke={COLORS.neighborStroke}
              strokeWidth="1.2"
            />
          ))}

          {/* 目标国 */}
          <path d={mainPath(target)} fill={COLORS.targetFill} stroke={COLORS.targetStroke} strokeWidth="2" />
        </svg>

        {/* inset 放大镜 */}
        <div
          style={{
            position: "absolute",
            ...insetPosition,
            width: INSET_W,
            height: INSET_H,
            border: `1px solid ${COLORS.insetBorder}`,
            borderRadius: 12,
            background: COLORS.insetBg,
            boxShadow: "0 10px 22px rgba(0,0,0,0.10)",
            overflow: "hidden",
          }}
          title="放大镜：目标国家轮廓（10m）"
        >
          <svg width={INSET_W} height={INSET_H}>
            <rect x="0" y="0" width={INSET_W} height={INSET_H} fill={COLORS.insetBg} />
            <path d={insetPath(target10ForInset)} fill={COLORS.targetFill} stroke={COLORS.targetStroke} strokeWidth="2" />
          </svg>
        </div>
      </div>

      {/* 选项按钮 */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, maxWidth: MAIN_W }}>
        {options.map((o) => (
          <button
            key={String(o.id)}
            onClick={() => choose(o)}
            style={{
              padding: "14px 12px",
              borderRadius: 12,
              border: "1px solid #ddd",
              cursor: answered ? "default" : "pointer",
              background: "white",
              fontSize: 18,
              opacity: answered ? 0.85 : 1,
            }}
          >
            {o.properties?.zhName || idToZhName(o.id) || `未知(${String(o.id).padStart(3, "0")})`}
          </button>
        ))}
      </div>

      {/* 反馈 */}
      <div style={{ minHeight: 28, color: COLORS.text }}>
        <b>{msg}</b>
      </div>

      <div style={{ display: "flex", gap: 10, alignItems: "center", maxWidth: MAIN_W }}>
        {!finished ? (
          <>
            <PrimaryButton onClick={nextOrFinish} style={{ minWidth: 120 }} disabled={!answered}>
              下一题
            </PrimaryButton>
            <GhostButton onClick={baiduSearch} disabled={!answered}>
              百度查询
            </GhostButton>

            <div style={{ marginLeft: "auto", fontSize: 13, color: "#666" }}>
              （调试用）本游戏使用公开地图数据（Natural Earth / world-atlas）生成轮廓，仅供科普与娱乐。边界显示不代表官方立场或政治意图。
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 18, fontWeight: 900 }}>
              本局结束<br />
              最终得分：{score}
            </div>

            <div style={{ marginLeft: "auto", display: "flex", gap: 10, alignItems: "center" }}>
              {submitting ? <div style={{ color: "#666" }}>提交中…</div> : null}
              {submitErr ? <div style={{ color: "#b42318" }}>提交失败：{submitErr}</div> : null}
              {!submitting && !submitErr ? <div style={{ color: "#1f4ea5", fontWeight: 800 }}>✅ 已提交到排行榜</div> : null}
              <GhostButton onClick={() => onExitToRegionSelect(score)}>返回大区</GhostButton>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
