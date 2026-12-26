/**
 * duHell fork: the line a failover step leaves in the timeline, in the server's notice language.
 * Clients of this fork say it in their own language, from the data beside it; every other one, such
 * as the phone app from a store, shows this text as is. A phone cuts a row after some 50
 * characters, so names and reason come first.
 */
import type { OrchestrationV2AccountSwitch } from "@t3tools/contracts/orchestrationV2";

interface Wording {
  readonly causes: Record<
    NonNullable<Extract<OrchestrationV2AccountSwitch, { type: "switch" }>["reason"]>["cause"],
    string
  >;
  readonly asked: string;
  readonly switched: string;
  readonly switchedPaid: string;
  readonly waiting: string;
  readonly waitingAlone: string;
  readonly back: string;
  readonly failed: string;
}

const ENGLISH = "en";

/** `en` is what clients before the data beside the text read the step from, so its form stays. */
const WORDINGS: Record<string, Wording> = {
  en: {
    causes: {
      "usage limit reached": "usage limit reached on {from}",
      "signed out": "signed out on {from}",
      "out of API credit": "out of API credit on {from}",
      "subscription payment past due": "subscription payment past due on {from}",
      "API spend limit reached": "API spend limit reached on {from}",
    },
    asked: "asked for by the agent",
    switched: "Switched to {to}: {reason}",
    switchedPaid: "Switched to {to} (paid API account): {reason}",
    waiting: "Waiting: {reason}, and the backup {backup} is not usable either",
    waitingAlone: "Waiting: {reason}, and there is no backup account",
    back: "Back on {to}: usable again",
    failed: "Switch to {to} failed: {detail}",
  },
  de: {
    causes: {
      "usage limit reached": "{from} ist voll",
      "signed out": "{from} ist abgemeldet",
      "out of API credit": "API-Guthaben von {from} ist leer",
      "subscription payment past due": "Abo von {from} ist nicht bezahlt",
      "API spend limit reached": "API-Limit von {from} ist erreicht",
    },
    asked: "vom Agenten gewünscht",
    switched: "Gewechselt zu {to}: {reason}",
    switchedPaid: "Gewechselt zu {to} (API mit Abrechnung): {reason}",
    waiting: "Wartet: {reason}, Ersatzkonto {backup} auch nicht nutzbar",
    waitingAlone: "Wartet: {reason}, kein Ersatzkonto",
    back: "Zurück auf {to}: wieder nutzbar",
    failed: "Wechsel zu {to} fehlgeschlagen: {detail}",
  },
  es: {
    causes: {
      "usage limit reached": "límite de uso alcanzado en {from}",
      "signed out": "sesión cerrada en {from}",
      "out of API credit": "sin crédito de API en {from}",
      "subscription payment past due": "pago de la suscripción vencido en {from}",
      "API spend limit reached": "límite de gasto de API alcanzado en {from}",
    },
    asked: "lo pidió el agente",
    switched: "Cambiado a {to}: {reason}",
    switchedPaid: "Cambiado a {to} (API de pago): {reason}",
    waiting: "En espera: {reason}, el respaldo {backup} tampoco se puede usar",
    waitingAlone: "En espera: {reason}, sin cuenta de respaldo",
    back: "De vuelta en {to}: se puede usar de nuevo",
    failed: "Error al cambiar a {to}: {detail}",
  },
  fr: {
    causes: {
      "usage limit reached": "limite d’utilisation atteinte sur {from}",
      "signed out": "déconnecté de {from}",
      "out of API credit": "crédit API épuisé sur {from}",
      "subscription payment past due": "paiement de l’abonnement en retard sur {from}",
      "API spend limit reached": "limite de dépenses API atteinte sur {from}",
    },
    asked: "demandé par l’agent",
    switched: "Passage à {to} : {reason}",
    switchedPaid: "Passage à {to} (API payante) : {reason}",
    waiting: "En attente : {reason}, le compte de secours {backup} est aussi inutilisable",
    waitingAlone: "En attente : {reason}, aucun compte de secours",
    back: "Retour sur {to} : de nouveau utilisable",
    failed: "Échec du passage à {to} : {detail}",
  },
  ja: {
    causes: {
      "usage limit reached": "{from}の使用上限に達しました",
      "signed out": "{from}からサインアウトしています",
      "out of API credit": "{from}のAPIクレジットがありません",
      "subscription payment past due": "{from}のサブスクリプションの支払いが遅れています",
      "API spend limit reached": "{from}のAPI支出上限に達しました",
    },
    asked: "エージェントの要求",
    switched: "{to}に切り替え: {reason}",
    switchedPaid: "{to}（有料API）に切り替え: {reason}",
    waiting: "待機中: {reason}。予備の{backup}も使用不可",
    waitingAlone: "待機中: {reason}。予備アカウントなし",
    back: "{to}に復帰: 再び使用可能",
    failed: "{to}への切り替えに失敗: {detail}",
  },
  ko: {
    causes: {
      "usage limit reached": "{from} 사용 한도 도달",
      "signed out": "{from} 로그아웃됨",
      "out of API credit": "{from} API 크레딧 소진",
      "subscription payment past due": "{from} 구독 결제 연체",
      "API spend limit reached": "{from} API 지출 한도 도달",
    },
    asked: "에이전트 요청",
    switched: "{to}(으)로 전환됨: {reason}",
    switchedPaid: "{to}(유료 API)(으)로 전환됨: {reason}",
    waiting: "대기 중: {reason}, 예비 {backup}도 사용할 수 없음",
    waitingAlone: "대기 중: {reason}, 예비 계정 없음",
    back: "{to}(으)로 복귀: 다시 사용 가능",
    failed: "{to}(으)로 전환 실패: {detail}",
  },
  pl: {
    causes: {
      "usage limit reached": "osiągnięto limit użycia na {from}",
      "signed out": "wylogowano z {from}",
      "out of API credit": "brak środków API na {from}",
      "subscription payment past due": "zaległa płatność za subskrypcję {from}",
      "API spend limit reached": "osiągnięto limit wydatków API na {from}",
    },
    asked: "na prośbę agenta",
    switched: "Przełączono na {to}: {reason}",
    switchedPaid: "Przełączono na {to} (płatne API): {reason}",
    waiting: "Oczekiwanie: {reason}, zapasowe {backup} też jest niedostępne",
    waitingAlone: "Oczekiwanie: {reason}, brak konta zapasowego",
    back: "Powrót na {to}: znów dostępne",
    failed: "Nie udało się przełączyć na {to}: {detail}",
  },
  "pt-BR": {
    causes: {
      "usage limit reached": "limite de uso atingido em {from}",
      "signed out": "sessão encerrada em {from}",
      "out of API credit": "sem crédito de API em {from}",
      "subscription payment past due": "pagamento da assinatura atrasado em {from}",
      "API spend limit reached": "limite de gastos da API atingido em {from}",
    },
    asked: "a pedido do agente",
    switched: "Alterado para {to}: {reason}",
    switchedPaid: "Alterado para {to} (API paga): {reason}",
    waiting: "Aguardando: {reason}, a reserva {backup} também não pode ser usada",
    waitingAlone: "Aguardando: {reason}, sem conta reserva",
    back: "De volta a {to}: disponível novamente",
    failed: "Falha ao mudar para {to}: {detail}",
  },
  ru: {
    causes: {
      "usage limit reached": "достигнут лимит использования {from}",
      "signed out": "выполнен выход из {from}",
      "out of API credit": "закончились средства API на {from}",
      "subscription payment past due": "просрочен платёж за подписку {from}",
      "API spend limit reached": "достигнут лимит расходов API на {from}",
    },
    asked: "по просьбе агента",
    switched: "Переключено на {to}: {reason}",
    switchedPaid: "Переключено на {to} (платный API): {reason}",
    waiting: "Ожидание: {reason}, резервный {backup} тоже недоступен",
    waitingAlone: "Ожидание: {reason}, резервного аккаунта нет",
    back: "Снова на {to}: опять доступен",
    failed: "Не удалось переключиться на {to}: {detail}",
  },
  sv: {
    causes: {
      "usage limit reached": "användningsgränsen nådd på {from}",
      "signed out": "utloggad från {from}",
      "out of API credit": "slut på API-kredit på {from}",
      "subscription payment past due": "prenumerationsbetalningen är försenad på {from}",
      "API spend limit reached": "API-utgiftsgränsen nådd på {from}",
    },
    asked: "agenten bad om det",
    switched: "Bytte till {to}: {reason}",
    switchedPaid: "Bytte till {to} (betalt API): {reason}",
    waiting: "Väntar: {reason}, reserven {backup} går inte heller att använda",
    waitingAlone: "Väntar: {reason}, inget reservkonto",
    back: "Tillbaka på {to}: går att använda igen",
    failed: "Bytet till {to} misslyckades: {detail}",
  },
  zh: {
    causes: {
      "usage limit reached": "{from} 已达使用上限",
      "signed out": "{from} 已退出登录",
      "out of API credit": "{from} 的 API 额度已用完",
      "subscription payment past due": "{from} 的订阅付款已逾期",
      "API spend limit reached": "{from} 已达 API 支出上限",
    },
    asked: "应代理要求",
    switched: "已切换到 {to}：{reason}",
    switchedPaid: "已切换到 {to}（付费 API）：{reason}",
    waiting: "等待中：{reason}，备用账号 {backup} 也不可用",
    waitingAlone: "等待中：{reason}，没有备用账号",
    back: "已回到 {to}：恢复可用",
    failed: "切换到 {to} 失败：{detail}",
  },
};

/** The wording for a locale such as `de` or `de-AT`; English for one there is none for. */
function wordingFor(language: string): Wording {
  const wanted = language.trim().replace("_", "-").toLowerCase();
  const base = wanted.split("-")[0]!;
  const known = Object.keys(WORDINGS);
  const match =
    known.find((locale) => locale.toLowerCase() === wanted) ??
    known.find((locale) => locale.toLowerCase().split("-")[0] === base);
  return WORDINGS[match ?? ENGLISH]!;
}

/** Fills in one pass, so a name that holds braces stays as it is. */
const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (slot, key: string) => values[key] ?? slot);

export function failoverNoticeText(step: OrchestrationV2AccountSwitch, language: string): string {
  const wording = wordingFor(language);
  const because = (reason: { readonly cause: keyof Wording["causes"]; readonly from: string }) =>
    fill(wording.causes[reason.cause], { from: reason.from });
  switch (step.type) {
    case "switch":
      return fill(step.paid ? wording.switchedPaid : wording.switched, {
        to: step.to,
        reason: step.reason === null ? wording.asked : because(step.reason),
      });
    case "wait":
      return step.backup === null
        ? fill(wording.waitingAlone, { reason: because(step.reason) })
        : fill(wording.waiting, { reason: because(step.reason), backup: step.backup });
    case "back":
      return fill(wording.back, { to: step.to });
    case "failed":
      return fill(wording.failed, { to: step.to, detail: step.detail });
  }
}
