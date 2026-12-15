/**
 * THE REGISTER of every SMS text the app can send (S-172). One file, so that the list the owner files on the DLT portal is exactly the list
 * in the code, and a test (tests/civic/providers/smsRegister.test.ts) fails when a send path uses a text that is not here.
 *
 * Each entry is one DLT template: an id, a category, a language, the body with its variables as `{{name}}` or `{{name:maxLength}}`
 * (default maximum 30 characters), and where the app sends it from. The DLT template id is NOT here: the telecom regulator's portal issues it
 * and the owner supplies it with CIVIC_SMS_TEMPLATES_FILE (see sms.ts). sms.ts builds its default templates from this register, so there is no second list.
 *
 * DLT rules in short, written from general knowledge and NOT checked against any gateway or the regulator: CHECK EVERY LINE AGAINST THE CHOSEN GATEWAY'S OWN DOCUMENTS.
 *  - the sender id (header) must be registered by the entity, usually six letters;
 *  - each text must be registered as a template before it can be sent, with its variable slots marked;
 *  - a message is delivered only when the sender id, the template id and the text all match what was registered;
 *  - a template has a category (service, transactional, OTP, promotional) that decides the hours it may be sent and whether a recipient's opt-out applies;
 *  - the entity must be registered first, and links or callback numbers in a text may need registering too;
 *  - a Telugu text is sent as Unicode and takes more segments than the same length in English.
 */
export type RegisteredCategory = "otp" | "transactional" | "service" | "promotional";
export interface RegisteredSms {
  id: string; category: RegisteredCategory; language: "en" | "te"; body: string;
  /** What the person is doing when the text is sent. */
  purpose: string;
  /** Source files (relative to the repository root) that send it. A send path in a file not listed in SMS_SEND_FILES fails the register test. */
  sentFrom: string[];
}

export const SMS_REGISTER: RegisteredSms[] = [
  { id: "otp", category: "otp", language: "en", purpose: "sign-up, sign-in recovery and add-phone code", sentFrom: ["server/civic/identity/routes.ts"],
    body: "People Pulse code: {{code:8}}. Valid for 5 minutes. Do not share it." },
  { id: "pin_lockout", category: "service", language: "en", purpose: "tells a number's owner that sign-in was locked after wrong PINs", sentFrom: ["server/civic/identity/service.ts"],
    body: "People Pulse: sign-in for a person linked to your number was locked from one device after repeated wrong PINs. It unlocks automatically in 30 minutes. You can reset the PIN with a code sent to this number." },
  { id: "adult_added", category: "service", language: "en", purpose: "tells a number's owner that another adult was linked to it", sentFrom: ["server/civic/identity/routes.ts"],
    body: "People Pulse: another adult was added to your number. If this was not you, reply STOP or contact the grievance officer." },
  { id: "issue_reference", category: "transactional", language: "en", purpose: "sends the reference of an issue filed by phone", sentFrom: ["server/civic/channels/routes.ts"],
    body: "People Pulse: your issue reference is {{ref:40}}. We never ask for OTP or bank details." },
  { id: "ivr_failed", category: "service", language: "en", purpose: "tells a caller their phone filing did not go through", sentFrom: ["server/civic/channels/routes.ts"],
    body: "People Pulse: we could not file this by phone. Please sign up or sign in on the app, then try again. We never ask for OTP or bank details." },
  { id: "enrol_activation", category: "transactional", language: "en", purpose: "volunteer-assisted enrolment: activation code and code, with the notice", sentFrom: ["server/civic/identity/enrolment.ts"],
    body: "{{notice:1500}}\n\nPeople Pulse activation. Code: {{activation:16}}  OTP: {{otp:8}}\nEnter both in the app and choose your OWN PIN. Never tell the PIN to anyone, including the volunteer. Valid 72 hours (OTP 5 minutes)." },
  { id: "household_invite", category: "service", language: "en", purpose: "invites an adult to a household, with the consent notice", sentFrom: ["server/civic/households/routes.ts"],
    body: "{{te:1500}}\n\n{{en:1500}}\n\nInvite code: {{invite:40}}\nValid 72 hours. [DRAFT NOTICE {{version:20}}]" },
  // Government notifications (server/civic/notify): SMS fallback. The Telugu text is a DRAFT that needs human review.
  { id: "notify_sms_en", category: "service", language: "en", purpose: "government notification, SMS fallback, English", sentFrom: ["server/civic/notify/delivery.ts"],
    body: "People Pulse [{{word:30}}] {{org:60}}: {{text:480}} We never ask for OTP, PIN, payment or login." },
  { id: "notify_sms_te", category: "service", language: "te", purpose: "government notification, SMS fallback, Telugu (draft, needs review)", sentFrom: ["server/civic/notify/delivery.ts"],
    body: "పీపుల్ పల్స్ [{{word:30}}] {{org:60}}: {{text:480}} మేము ఎప్పుడూ OTP, PIN, చెల్లింపు లేదా లాగిన్ అడగము." },
];

/** Every source file that sends SMS, found by hand and kept honest by the test. Add a file here AND its text to the register in the same change. */
export const SMS_SEND_FILES = [
  "server/civic/channels/routes.ts", "server/civic/households/routes.ts", "server/civic/identity/enrolment.ts",
  "server/civic/identity/routes.ts", "server/civic/identity/service.ts", "server/civic/notify/delivery.ts",
];
