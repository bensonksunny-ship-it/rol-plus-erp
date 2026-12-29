"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { auth } from "@/services/firebase/firebase";

type Today = {
  staff: { id: string; displayName: string };
  date: string; weekday: string; serverTime: string;
  weekOff: boolean; attendance: { status?: string; loginTime?: string } | null;
  photoRequired: boolean;
};

async function token() {
  const current = auth.currentUser;
  if (!current) throw new Error("Please sign in again.");
  return current.getIdToken();
}

export default function StaffCheckInPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [today, setToday] = useState<Today | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [captured, setCaptured] = useState<Blob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const idToken = await token();
      const response = await fetch("/api/staff-connect/attendance", {
        headers: { Authorization: `Bearer ${idToken}` }, cache: "no-store",
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to load attendance.");
      setToday(data);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load attendance."); }
  }, []);

  useEffect(() => { void load(); return () => streamRef.current?.getTracks().forEach(t => t.stop()); }, [load]);

  async function startCamera() {
    setError(""); setCaptured(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 960 } },
      });
      streamRef.current?.getTracks().forEach(t => t.stop());
      streamRef.current = stream;
      if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play(); }
      setCameraReady(true);
    } catch {
      setError("Camera access is required. Allow camera permission in your browser and try again.");
    }
  }

  function capture() {
    const video = videoRef.current, canvas = canvasRef.current;
    if (!video || !canvas || !video.videoWidth) return;
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(video, 0, 0);
    canvas.toBlob(blob => { if (blob) setCaptured(blob); }, "image/jpeg", 0.88);
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    setCameraReady(false);
  }

  async function submit() {
    if (!captured) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const idToken = await token();
      const body = new FormData();
      body.append("photo", captured, "staff-selfie.jpg");
      const response = await fetch("/api/staff-connect/attendance", {
        method: "POST", headers: { Authorization: `Bearer ${idToken}` }, body,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Attendance could not be recorded.");
      setMessage(`Login recorded at ${data.loginTime} IST.`);
      setCaptured(null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Attendance could not be recorded."); }
    finally { setBusy(false); }
  }

  const statusLabel = (status?: string) => ({
    on_time: "On time", late: "Late login",
    on_time_permission: "On time – approved permission",
    late_permission_exceeded: "Late – permission exceeded",
    week_off: "Week off", leave: "Approved leave", absent: "Absent",
  }[status ?? ""] ?? status ?? "Not recorded");

  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: "24px 16px 48px" }}>
      <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".12em", color: "var(--color-accent)" }}>ROL STAFF CONNECT</div>
      <h1 style={{ fontSize: 27, fontWeight: 850, margin: "6px 0" }}>Daily attendance</h1>
      <p style={{ color: "var(--color-text-secondary)", marginBottom: 20 }}>Official login time: 10:30 AM · India Standard Time</p>

      {error && <div role="alert" style={{ padding: 12, borderRadius: 10, marginBottom: 12, color: "var(--color-danger)", background: "var(--color-danger-dim)" }}>{error}</div>}
      {message && <div role="status" style={{ padding: 12, borderRadius: 10, marginBottom: 12, color: "var(--color-success)", background: "var(--color-success-dim)" }}>{message}</div>}

      {today ? <>
        <section style={{ border: "1px solid var(--color-border)", background: "var(--color-surface)", borderRadius: 16, padding: 18, marginBottom: 16 }}>
          <div style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{today.weekday} · {today.date}</div>
          <div style={{ fontSize: 20, fontWeight: 800, marginTop: 4 }}>{today.staff.displayName}</div>
          <div style={{ fontSize: 13, color: "var(--color-text-secondary)", marginTop: 8 }}>Server time: {today.serverTime} IST</div>
        </section>

        {today.weekOff ? (
          <section style={{ padding: 24, borderRadius: 16, textAlign: "center", background: "var(--color-info-dim)", border: "1px solid var(--color-border)" }}>
            <div style={{ fontSize: 38 }}>🌿</div>
            <h2 style={{ fontSize: 20, fontWeight: 850, margin: "8px 0" }}>Enjoy your weekly off!</h2>
            <p style={{ color: "var(--color-text-secondary)" }}>Today is your assigned weekly off. No selfie or attendance login is required.</p>
          </section>
        ) : today.attendance ? (
          <section style={{ padding: 22, borderRadius: 16, textAlign: "center", background: "var(--color-success-dim)", border: "1px solid var(--color-border)" }}>
            <div style={{ fontSize: 34 }}>✓</div>
            <h2 style={{ fontSize: 19, fontWeight: 850, margin: "8px 0" }}>Attendance recorded</h2>
            <div>{today.attendance.loginTime} IST</div>
            <strong style={{ display: "block", marginTop: 7 }}>{statusLabel(today.attendance.status)}</strong>
            <p style={{ color: "var(--color-text-secondary)", fontSize: 12, marginTop: 8 }}>Your first login of the day has been saved.</p>
          </section>
        ) : (
          <section style={{ border: "1px solid var(--color-border)", background: "var(--color-surface)", borderRadius: 16, padding: 18 }}>
            <h2 style={{ fontSize: 18, fontWeight: 800 }}>Take your attendance selfie</h2>
            <p style={{ fontSize: 13, color: "var(--color-text-secondary)", margin: "6px 0 14px" }}>Use the live camera below. Your login time is recorded by the server when you submit.</p>
            <div style={{ overflow: "hidden", borderRadius: 12, background: "#111", aspectRatio: "4 / 3", display: "grid", placeItems: "center" }}>
              {captured ? <img src={URL.createObjectURL(captured)} alt="Captured attendance selfie preview" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> :
                <video ref={videoRef} playsInline muted style={{ width: "100%", height: "100%", objectFit: "cover", display: cameraReady ? "block" : "none" }} />}
              {!captured && !cameraReady && <span style={{ color: "white", fontSize: 13 }}>Camera preview will appear here</span>}
            </div>
            <canvas ref={canvasRef} style={{ display: "none" }} />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 9, marginTop: 13 }}>
              {!cameraReady && !captured && <button onClick={startCamera} style={btn}>Open camera</button>}
              {cameraReady && <button onClick={capture} style={btn}>Capture photo</button>}
              {captured && <>
                <button onClick={() => { setCaptured(null); void startCamera(); }} style={secondary}>Retake</button>
                <button onClick={submit} disabled={busy} style={btn}>{busy ? "Submitting…" : "Submit attendance"}</button>
              </>}
            </div>
            <p style={{ fontSize: 11, color: "var(--color-text-secondary)", marginTop: 12 }}>Accepted: JPG/PNG/WebP · Maximum 5 MB. Photos are stored in private staff-attendance storage.</p>
          </section>
        )}
      </> : <div style={{ padding: 20, textAlign: "center", color: "var(--color-text-secondary)" }}>Loading today's attendance…</div>}
    </main>
  );
}

const btn: React.CSSProperties = { minHeight: 46, border: 0, borderRadius: 10, padding: "10px 14px", background: "var(--color-accent)", color: "#101010", fontWeight: 850 };
const secondary: React.CSSProperties = { minHeight: 46, border: "1px solid var(--color-border)", borderRadius: 10, padding: "10px 14px", background: "var(--color-surface-2)", color: "var(--color-text-primary)", fontWeight: 750 };
