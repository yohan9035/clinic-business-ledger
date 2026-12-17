// Supabase 연결 정보. 둘 다 사이트에 공개되어도 되는 값입니다.
// 절대 service_role(secret) 키를 여기에 넣지 마세요.
window.LEDGER_CONFIG = {
  supabaseUrl: "https://pockjtnipzwhkdlymcaz.supabase.co",
  supabaseKey: "sb_publishable_w7R2dyZryn1XQxXDO_oo9Q_sg_xPy2U",
  // 자동가입 방지(Cloudflare Turnstile) 사이트 키. 비워 두면 꺼짐. (공개돼도 되는 값)
  turnstileSiteKey: "0x4AAAAAAGzk-6Cf4XYiDWJG"
};
