import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FormField } from "./FormField";

describe("FormField", () => {
  it("renders a vertical label, control, and optional error without owning the control", () => {
    const html = renderToStaticMarkup(
      <FormField
        className="feature-field"
        label="Name"
        labelClassName="feature-label"
        error="Name is required"
        errorClassName="feature-error"
      >
        <input className="feature-input" />
      </FormField>,
    );

    expect(html).toContain("<label class=\"lens-form-field feature-field\"");
    expect(html).toContain("<span class=\"lens-form-field-label feature-label\">Name</span>");
    expect(html).toContain("<input class=\"feature-input\"/>");
    expect(html).toContain("<p class=\"lens-form-field-error feature-error\">Name is required</p>");
  });

  it("supports detached label semantics for controls that need htmlFor", () => {
    const html = renderToStaticMarkup(
      <FormField
        as="div"
        label="Task"
        labelAs="label"
        labelProps={{ htmlFor: "task-input" }}
      >
        <textarea id="task-input" />
      </FormField>,
    );

    expect(html).toContain("<div class=\"lens-form-field\"");
    expect(html).toContain("<label for=\"task-input\" class=\"lens-form-field-label\">Task</label>");
    expect(html).toContain("<textarea id=\"task-input\"></textarea>");
  });
});
