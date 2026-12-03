package provider

import (
	"context"
	"math"
	"time"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/setvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/setplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// tokenResource is hangar_token: an API token of the user's, for CI or a harness. Tokens cannot be changed,
// so any change makes a new one.
type tokenResource struct{ configured }

type tokenModel struct {
	ID              types.String `tfsdk:"id"`
	Name            types.String `tfsdk:"name"`
	ExpiresInDays   types.Int64  `tfsdk:"expires_in_days"`
	Scopes          types.Set    `tfsdk:"scopes"`
	LimitTemplate   types.String `tfsdk:"limit_template"`
	LimitNamePrefix types.String `tfsdk:"limit_name"`
	LimitProvider   types.String `tfsdk:"limit_provider"`
	Token           types.String `tfsdk:"token"`
	ExpiresAt       types.String `tfsdk:"expires_at"`
}

var tokenScopes = []string{"envs:read", "envs:create", "envs:run", "envs:pause", "envs:delete", "snapshots:write", "zones:request", "webhooks:manage", "admin"}

func newTokenResource() resource.Resource { return &tokenResource{} }

func (r *tokenResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_token"
}

func (r *tokenResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	limit := func(description string) schema.StringAttribute {
		return schema.StringAttribute{Optional: true, Description: description, PlanModifiers: replace, Validators: notEmpty}
	}
	resp.Schema = schema.Schema{
		Description: "An API token of yours. Any change makes a new token. Import it by id; the token itself is shown only when it is made, so an imported one has none.",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name": schema.StringAttribute{Required: true, Description: "Where it is used, so you know what to revoke.", PlanModifiers: replace},
			"expires_in_days": schema.Int64Attribute{
				Optional: true, Computed: true,
				Description: "Days it lives; the broker's policy sets the most (and a default, when unset). Read back from the token, so an imported one has it too.",
				PlanModifiers: []planmodifier.Int64{
					int64planmodifier.UseStateForUnknown(),
					// A different lifetime is a new token; a token whose lifetime was not known yet (null) is not replaced for it.
					int64planmodifier.RequiresReplaceIf(func(_ context.Context, req planmodifier.Int64Request, resp *int64planmodifier.RequiresReplaceIfFuncResponse) {
						resp.RequiresReplace = !req.StateValue.IsNull() && !req.PlanValue.IsUnknown()
					}, "A different lifetime makes a new token.", "A different lifetime makes a new token."),
				},
			},
			"scopes": schema.SetAttribute{
				ElementType: types.StringType, Optional: true, Computed: true,
				Description:   "What it may do; everything you can (admin) when unset.",
				PlanModifiers: []planmodifier.Set{setplanmodifier.RequiresReplaceIfConfigured(), setplanmodifier.UseStateForUnknown()},
				Validators:    []validator.Set{setvalidator.ValueStringsAre(stringvalidator.OneOf(tokenScopes...))},
			},
			"limit_template": limit("Only environments from this template."),
			"limit_name":     limit("Only environments whose names match this, like ci-*."),
			"limit_provider": limit("Only environments on this provider."),
			"token":          schema.StringAttribute{Computed: true, Sensitive: true, Description: "The token. Null after an import.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"expires_at":     schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

func (r *tokenResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan tokenModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	request := client.CreateApiTokenRequest{Name: plan.Name.ValueString(), Scopes: stringsOf(ctx, plan.Scopes, &resp.Diagnostics)}
	if !plan.ExpiresInDays.IsNull() && !plan.ExpiresInDays.IsUnknown() {
		days := plan.ExpiresInDays.ValueInt64()
		request.ExpiresInDays = &days
	}
	if limits := (client.TokenLimits{Template: optional(plan.LimitTemplate), Name: optional(plan.LimitNamePrefix), Provider: optional(plan.LimitProvider)}); limits != (client.TokenLimits{}) {
		request.Limits = &limits
	}
	if resp.Diagnostics.HasError() {
		return
	}
	var made client.CreateApiTokenResponse
	if err := r.client.Do(ctx, client.OpCreateToken, nil, request, &made); err != nil {
		failed(&resp.Diagnostics, "create the token", err)
		return
	}
	plan.Token = types.StringValue(made.Token)
	plan.readView(ctx, client.ApiToken{ID: made.ID, Name: made.Name, Scopes: made.Scopes, Limits: made.Limits, ExpiresAt: made.ExpiresAt, CreatedAt: made.CreatedAt}, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (m *tokenModel) readView(ctx context.Context, view client.ApiToken, diags *diag.Diagnostics) {
	m.ID = types.StringValue(view.ID)
	m.Name = types.StringValue(view.Name)
	m.Scopes = setOf(ctx, view.Scopes, diags)
	m.ExpiresAt = stringOrNull(view.ExpiresAt)
	m.ExpiresInDays = types.Int64Null()
	if view.ExpiresAt != nil {
		created, errCreated := time.Parse(time.RFC3339, view.CreatedAt)
		expires, errExpires := time.Parse(time.RFC3339, *view.ExpiresAt)
		if errCreated == nil && errExpires == nil {
			m.ExpiresInDays = types.Int64Value(int64(math.Round(expires.Sub(created).Hours() / 24)))
		}
	}
	m.LimitTemplate, m.LimitNamePrefix, m.LimitProvider = types.StringNull(), types.StringNull(), types.StringNull()
	if view.Limits != nil {
		m.LimitTemplate = stringOrNull(view.Limits.Template)
		m.LimitNamePrefix = stringOrNull(view.Limits.Name)
		m.LimitProvider = stringOrNull(view.Limits.Provider)
	}
}

func (r *tokenResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state tokenModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var list struct {
		Items []client.ApiToken `json:"items"`
	}
	if err := r.client.Do(ctx, client.OpListTokens, nil, nil, &list); err != nil {
		failed(&resp.Diagnostics, "list your tokens", err)
		return
	}
	for _, token := range list.Items {
		if token.ID == state.ID.ValueString() {
			state.readView(ctx, token, &resp.Diagnostics)
			if state.Token.IsUnknown() {
				state.Token = types.StringNull()
			}
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	// Revoked (or expired and swept): gone.
	resp.State.RemoveResource(ctx)
}

func (r *tokenResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	// Every attribute that can change replaces the token; nothing is left to update in place.
	var plan tokenModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *tokenResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state tokenModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteToken, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "revoke the token", err)
	}
}

func (r *tokenResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("token"), types.StringNull())...)
}
