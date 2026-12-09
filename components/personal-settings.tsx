"use client";

import type { RunAppAction } from "@/lib/shared/schemas/app-input";

import { signOut } from "next-auth/react";
import { useState } from "react";
import { PROFILE_NAME_MAX_LENGTH } from "@/lib/shared/schemas/user-profile";
import type { AppUser } from "@/lib/shared/types";
import { SettingsSection } from "./settings-section";

export function PersonalSettings({ user, run }: {
  user: AppUser;
  run: RunAppAction;
}) {
  const [nameDraft, setNameDraft] = useState({ value: user.name, base: user.name });
  const name = nameDraft.value === nameDraft.base ? user.name : nameDraft.value;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedEmailEnabled = user.monthlyEmailEnabled === true;
  const [emailDraft, setEmailDraft] = useState({ value: savedEmailEnabled, base: savedEmailEnabled });
  const emailEnabled = emailDraft.value === emailDraft.base ? savedEmailEnabled : emailDraft.value;
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const busy = saving || emailSaving || loggingOut;

  return <section className="settings-group" aria-labelledby="personal-settings-title">
    <div className="settings-group-heading"><h2 id="personal-settings-title">個人設定</h2><p>あなたのプロフィールとメール通知を設定します。</p></div>
    <SettingsSection title="基本情報" contentClassName="personal-settings-panel">
      <form onSubmit={async event => {
        event.preventDefault();
        setError(null);
        setSaving(true);
        try {
          await run({ action: "updateProfile", name }, "ユーザー名を変更しました。");
          setNameDraft({ value: name.trim(), base: name.trim() });
        }
        catch (failure) { setError(failure instanceof Error ? failure.message : "ユーザー名を保存できませんでした。"); }
        finally { setSaving(false); }
      }}>
        <label htmlFor="profile-name">ユーザー名<input id="profile-name" required maxLength={PROFILE_NAME_MAX_LENGTH} value={name} disabled={busy} onChange={event => setNameDraft({ value: event.target.value, base: user.name })} autoComplete="nickname" /></label>
        <p>支払者やホームの共有費配分に表示する名前です。</p>
        <div className="personal-account-email"><span>メールアドレス</span><b>{user.email}</b></div>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="secondary" disabled={busy || !name.trim() || name.trim() === user.name}>{saving ? "保存中…" : "変更を保存"}</button>
      </form>
      <div className="personal-session">
        <button type="button" className="secondary" disabled={busy} onClick={async () => {
          setLogoutError(null);
          setLoggingOut(true);
          try { await signOut({ redirectTo: "/" }); }
          catch { setLogoutError("ログアウトできませんでした。もう一度お試しください。"); setLoggingOut(false); }
        }}>{loggingOut ? "ログアウト中…" : "ログアウト"}</button>
        {logoutError && <p className="form-error" role="alert">{logoutError}</p>}
      </div>
    </SettingsSection>
    <SettingsSection title="月次メール" contentClassName="personal-settings-panel">
      <form onSubmit={async event => {
        event.preventDefault();
        setEmailError(null);
        setEmailSaving(true);
        try {
          await run({ action: "updateMonthlyEmailSettings", enabled: emailEnabled }, "月次メールの設定を保存しました。");
          setEmailDraft({ value: emailEnabled, base: emailEnabled });
        } catch (failure) {
          setEmailError(failure instanceof Error ? failure.message : "月次メールの設定を保存できませんでした。");
        } finally { setEmailSaving(false); }
      }}>
        <label className="monthly-email-toggle" htmlFor="monthly-email-enabled">
          <input id="monthly-email-enabled" type="checkbox" checked={emailEnabled} disabled={busy}
            aria-describedby="monthly-email-description" onChange={event => setEmailDraft({ value: event.target.checked, base: savedEmailEnabled })} />
          月次メールを受け取る
        </label>
        <p id="monthly-email-description">毎月1日午前10時ごろ（日本時間）に、前月の明細と現在の未精算をまとめて送ります。有効にすると翌月1日から配信します。</p>
        <div className="personal-account-email"><span>送信先</span><b>{user.email}</b></div>
        <p>所属するワークスペースの内容を1通にまとめ、全明細をCSVで添付します。</p>
        {emailError && <p className="form-error" role="alert">{emailError}</p>}
        <button className="secondary" disabled={busy || emailEnabled === savedEmailEnabled}>{emailSaving ? "保存中…" : "通知設定を保存"}</button>
      </form>
    </SettingsSection>
  </section>;
}
