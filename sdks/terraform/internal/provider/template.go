package provider

import (
	"context"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type templateResource struct{ configured }

type templateModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	Source      types.String `tfsdk:"source"`
	Description types.String `tfsdk:"description"`
	Tags        types.Set    `tfsdk:"tags"`
	Visibility  types.String `tfsdk:"visibility"`
	Ref         types.String `tfsdk:"ref"`
}

func newTemplateResource() resource.Resource { return &templateResource{} }

func (r *templateResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_template"
}

func (r *templateResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A template of yours: the YAML an environment is made from. Import it by name.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Computed: true, Description: "The template's name.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name":        schema.StringAttribute{Required: true, Description: "Its name; changing it makes a new template.", PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"source":      schema.StringAttribute{Required: true, Description: "The template's YAML."},
			"description": schema.StringAttribute{Optional: true, Validators: notEmpty},
			"tags":        schema.SetAttribute{ElementType: types.StringType, Optional: true, Computed: true, Description: "Tags people find it by in the catalog."},
			"visibility": schema.StringAttribute{
				Optional: true, Computed: true, Default: stringdefault.StaticString("private"),
				Description: "private, or public to list it in the catalog.",
				Validators:  []validator.String{stringvalidator.OneOf("private", "public")},
			},
			"ref": schema.StringAttribute{Computed: true, Description: "How environments name it: <owner>/<name>.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

func (m *templateModel) input(ctx context.Context, diags *diag.Diagnostics) client.TemplateInput {
	visibility := m.Visibility.ValueString()
	return client.TemplateInput{
		Name:        m.Name.ValueString(),
		Source:      m.Source.ValueString(),
		Description: optional(m.Description),
		Tags:        stringsOf(ctx, m.Tags, diags),
		Visibility:  &visibility,
	}
}

func (m *templateModel) read(ctx context.Context, view client.TemplateView, diags *diag.Diagnostics) {
	m.ID = types.StringValue(view.Name)
	m.Name = types.StringValue(view.Name)
	m.Source = types.StringValue(view.Source)
	m.Description = stringOrNull(view.Description)
	m.Tags = setOf(ctx, view.Tags, diags)
	m.Visibility = types.StringValue("private")
	if view.Visibility != nil {
		m.Visibility = types.StringValue(*view.Visibility)
	}
	m.Ref = types.StringValue(view.Ref)
}

func (r *templateResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan templateModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	input := plan.input(ctx, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.TemplateView
	if err := r.client.Do(ctx, client.OpCreateTemplate, nil, input, &view); err != nil {
		failed(&resp.Diagnostics, "create the template", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *templateResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state templateModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.TemplateView
	if err := r.client.Do(ctx, client.OpGetTemplate, []string{state.ID.ValueString()}, nil, &view); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the template", err)
		return
	}
	state.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *templateResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan templateModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	input := plan.input(ctx, &resp.Diagnostics)
	if input.Tags == nil {
		input.Tags = []string{}
	}
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.TemplateView
	if err := r.client.Do(ctx, client.OpUpdateTemplate, []string{plan.Name.ValueString()}, input, &view); err != nil {
		failed(&resp.Diagnostics, "update the template", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *templateResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state templateModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteTemplate, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "delete the template", err)
	}
}

func (r *templateResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
