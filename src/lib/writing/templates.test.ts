import { expect, test } from "bun:test";
import { fillTemplate, parseTemplateInput, templateFieldsIn, templateHasLink } from "./templates";

test("fields are filled in, unknown values and links stay", () => {
  const text = "Hi {{ First_Name }}, how is {{company_name}}? {{booking_link}}";
  expect(templateFieldsIn(text)).toEqual(["first_name", "company_name"]);
  const filled = fillTemplate(text, { first_name: "Asha $&", company_name: " " });
  expect(filled).toBe("Hi Asha $&, how is {{company_name}}? {{booking_link}}");
  expect(templateFieldsIn(filled)).toEqual(["company_name"]);
  expect(templateHasLink(filled)).toBe(true);
  // A value that looks like a field is not filled in again.
  expect(fillTemplate("{{first_name}}", { first_name: "{{last_name}}", last_name: "X" })).toBe("{{last_name}}");
});

test("a template is checked before it is saved", () => {
  expect(parseTemplateInput({ name: " First  reply ", body: " Hi {{first_name}} ", channel: "email", subject: "For {{company_name}}" })).toEqual({
    ok: true, value: { name: "First reply", body: "Hi {{first_name}}", channel: "email", subject: "For {{company_name}}", shared: false },
  });
  expect(parseTemplateInput({ name: "x", body: "y", channel: "whatsapp", subject: "dropped" })).toMatchObject({ ok: true, value: { subject: null } });
  for (const bad of [null, {}, { name: "x" }, { name: "x", body: " " }, { name: "x", body: "{{firstname}}" }, { name: "x", body: "{{meeting_link}}" }, { name: "x", body: "y", subject: "{{booking_link}}" }, { name: "x", body: "y", channel: "sms" }, { name: "x", body: "y", shared: "yes" }, { name: "x", body: "y", organizationId: "z" }]) {
    expect(parseTemplateInput(bad).ok).toBe(false);
  }
});
