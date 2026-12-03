package provider

import (
	"context"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var (
	replaceString = []planmodifier.String{stringplanmodifier.RequiresReplace()}
	keepString    = []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
)

// ---- hangar_share ----------------------------------------------------------------------------------------

// shareResource is hangar_share: someone's (or an org's) role in one of your environments.
type shareResource struct{ configured }

type shareModel struct {
	ID          types.String `tfsdk:"id"`
	Environment types.String `tfsdk:"environment"`
	With        types.String `tfsdk:"with"`
	Role        types.String `tfsdk:"role"`
}

func newShareResource() resource.Resource { return &shareResource{} }

func (r *shareResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_share"
}

func (r *shareResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Someone's role in an environment: a user, or every member of an org (org:<slug>). Import it as <environment>/<with>.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"environment": schema.StringAttribute{Required: true, Description: "The environment's id (env-...) or name.", PlanModifiers: replaceString},
			"with":        schema.StringAttribute{Required: true, Description: "A user id, or org:<slug>.", PlanModifiers: replaceString},
			"role": schema.StringAttribute{
				Required: true, Description: "viewer, user or admin.",
				Validators: []validator.String{stringvalidator.OneOf("viewer", "user", "admin")},
			},
		},
	}
}

func (r *shareResource) put(ctx context.Context, plan *shareModel) (*client.Share, error) {
	var list client.ShareList
	if err := r.client.Do(ctx, client.OpShare, []string{plan.Environment.ValueString()}, client.ShareRequest{With: plan.With.ValueString(), Role: plan.Role.ValueString()}, &list); err != nil {
		return nil, err
	}
	return findShare(list.Items, plan.With.ValueString()), nil
}

func findShare(items []client.Share, with string) *client.Share {
	for i := range items {
		if items[i].With == with {
			return &items[i]
		}
	}
	return nil
}

func (r *shareResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan shareModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	share, err := r.put(ctx, &plan)
	if err != nil {
		failed(&resp.Diagnostics, "share the environment", err)
		return
	}
	plan.ID = types.StringValue(plan.Environment.ValueString() + "/" + plan.With.ValueString())
	if share != nil {
		plan.Role = types.StringValue(share.Role)
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *shareResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state shareModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var list client.ShareList
	if err := r.client.Do(ctx, client.OpListShares, []string{state.Environment.ValueString()}, nil, &list); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the environment's shares", err)
		return
	}
	share := findShare(list.Items, state.With.ValueString())
	if share == nil {
		resp.State.RemoveResource(ctx)
		return
	}
	state.Role = types.StringValue(share.Role)
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *shareResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan shareModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if _, err := r.put(ctx, &plan); err != nil {
		failed(&resp.Diagnostics, "change the share", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *shareResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state shareModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	err := r.client.Do(ctx, client.OpUnshare, []string{state.Environment.ValueString(), state.With.ValueString()}, nil, nil)
	if err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "unshare the environment", err)
	}
}

func (r *shareResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	env, with, ok := twoPart(req.ID, "<environment>/<with>", &resp.Diagnostics)
	if !ok {
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), req.ID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("environment"), env)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("with"), with)...)
}

// ---- hangar_org ------------------------------------------------------------------------------------------

// orgResource is hangar_org: an org, which its creator owns.
type orgResource struct{ configured }

type orgModel struct {
	ID   types.String `tfsdk:"id"`
	Slug types.String `tfsdk:"slug"`
	Name types.String `tfsdk:"name"`
}

func newOrgResource() resource.Resource { return &orgResource{} }

func (r *orgResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_org"
}

func (r *orgResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "An org: environments, templates and webhooks its members share. You own the ones you make. Import it by slug.",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"slug": schema.StringAttribute{Required: true, Description: "Its short name in references (org/<slug>); changing it makes a new org.", PlanModifiers: replaceString},
			"name": schema.StringAttribute{Required: true, Description: "Its display name."},
		},
	}
}

func (r *orgResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan orgModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var org client.Org
	if err := r.client.Do(ctx, client.OpCreateOrg, nil, client.CreateOrgRequest{Slug: plan.Slug.ValueString(), Name: plan.Name.ValueString()}, &org); err != nil {
		failed(&resp.Diagnostics, "create the org", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, orgModel{ID: types.StringValue(org.Slug), Slug: types.StringValue(org.Slug), Name: types.StringValue(org.Name)})...)
}

func (r *orgResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state orgModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var org client.Org
	if err := r.client.Do(ctx, client.OpGetOrg, []string{state.ID.ValueString()}, nil, &org); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the org", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, orgModel{ID: types.StringValue(org.Slug), Slug: types.StringValue(org.Slug), Name: types.StringValue(org.Name)})...)
}

func (r *orgResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan orgModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var org client.Org
	if err := r.client.Do(ctx, client.OpRenameOrg, []string{plan.ID.ValueString()}, map[string]string{"name": plan.Name.ValueString()}, &org); err != nil {
		failed(&resp.Diagnostics, "rename the org", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, orgModel{ID: types.StringValue(org.Slug), Slug: types.StringValue(org.Slug), Name: types.StringValue(org.Name)})...)
}

func (r *orgResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state orgModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteOrg, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "delete the org", err)
	}
}

func (r *orgResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

// ---- hangar_org_member -----------------------------------------------------------------------------------

// orgMemberResource is hangar_org_member: someone's membership of an org, and their role in it.
type orgMemberResource struct{ configured }

type orgMemberModel struct {
	ID   types.String `tfsdk:"id"`
	Org  types.String `tfsdk:"org"`
	User types.String `tfsdk:"user"`
	Role types.String `tfsdk:"role"`
}

func newOrgMemberResource() resource.Resource { return &orgMemberResource{} }

func (r *orgMemberResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_org_member"
}

func (r *orgMemberResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Someone in an org, with their role. They must have signed in to Hangar once. Import it as <org>/<user>.",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"org":  schema.StringAttribute{Required: true, Description: "The org's slug.", PlanModifiers: replaceString},
			"user": schema.StringAttribute{Required: true, Description: "Their user id.", PlanModifiers: replaceString},
			"role": schema.StringAttribute{
				Optional: true, Computed: true, Default: stringdefault.StaticString("member"),
				Description: "member, admin or owner.",
				Validators:  []validator.String{stringvalidator.OneOf("member", "admin", "owner")},
			},
		},
	}
}

func (r *orgMemberResource) put(ctx context.Context, plan *orgMemberModel) error {
	role := plan.Role.ValueString()
	var org client.Org
	return r.client.Do(ctx, client.OpPutOrgMember, []string{plan.Org.ValueString()}, client.OrgMemberRequest{User: plan.User.ValueString(), Role: &role}, &org)
}

func (r *orgMemberResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan orgMemberModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.put(ctx, &plan); err != nil {
		failed(&resp.Diagnostics, "add the member", err)
		return
	}
	plan.ID = types.StringValue(plan.Org.ValueString() + "/" + plan.User.ValueString())
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *orgMemberResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state orgMemberModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var org client.Org
	if err := r.client.Do(ctx, client.OpGetOrg, []string{state.Org.ValueString()}, nil, &org); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the org", err)
		return
	}
	for _, member := range org.Members {
		if member.User == state.User.ValueString() {
			state.Role = types.StringValue(member.Role)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *orgMemberResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan orgMemberModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.put(ctx, &plan); err != nil {
		failed(&resp.Diagnostics, "change the member's role", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *orgMemberResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state orgMemberModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	err := r.client.Do(ctx, client.OpRemoveOrgMember, []string{state.Org.ValueString(), state.User.ValueString()}, nil, nil)
	if err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "remove the member", err)
	}
}

func (r *orgMemberResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	org, user, ok := twoPart(req.ID, "<org>/<user>", &resp.Diagnostics)
	if !ok {
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), req.ID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("org"), org)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("user"), user)...)
}
