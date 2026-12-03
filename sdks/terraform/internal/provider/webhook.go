package provider

import (
	"context"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/setvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ---- hangar_webhook --------------------------------------------------------------------------------------

type webhookResource struct{ configured }

type webhookModel struct {
	ID          types.String `tfsdk:"id"`
	URL         types.String `tfsdk:"url"`
	Events      types.Set    `tfsdk:"events"`
	Description types.String `tfsdk:"description"`
	Org         types.String `tfsdk:"org"`
	Enabled     types.Bool   `tfsdk:"enabled"`
	Owner       types.String `tfsdk:"owner"`
	Secret      types.String `tfsdk:"secret"`
}

func newWebhookResource() resource.Resource { return &webhookResource{} }

func (r *webhookResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_webhook"
}

func (r *webhookResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A URL Hangar POSTs signed events to. Import it by id; its secret is shown only when it is made, so an imported one has none.",
		Attributes: map[string]schema.Attribute{
			"id":  schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"url": schema.StringAttribute{Required: true, Description: "http or https; the broker refuses private addresses unless its operator allows them."},
			"events": schema.SetAttribute{
				ElementType: types.StringType, Required: true, Description: "The event types it gets, like env.ready.",
				Validators: []validator.Set{setvalidator.SizeAtLeast(1)},
			},
			"description": schema.StringAttribute{Optional: true, Description: "Where it goes, what reads it.", Validators: notEmpty},
			"org":         schema.StringAttribute{Optional: true, Description: "Make it the org's (it gets the org's events; its admins manage it); changing it makes a new webhook.", PlanModifiers: replaceString, Validators: notEmpty},
			"enabled":     schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true), Description: "A paused webhook gets no deliveries."},
			"owner":       schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"secret":      schema.StringAttribute{Computed: true, Sensitive: true, Description: "The signing secret receivers check X-Hangar-Signature with. Null after an import.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

func (m *webhookModel) read(ctx context.Context, view client.Webhook, diags *diag.Diagnostics) {
	m.ID = types.StringValue(view.ID)
	m.URL = types.StringValue(view.URL)
	m.Events = setOf(ctx, view.Events, diags)
	m.Description = stringOrNull(view.Description)
	if view.Description != nil && *view.Description == "" {
		m.Description = types.StringNull()
	}
	m.Org = stringOrNull(view.Org)
	m.Enabled = types.BoolValue(view.Enabled)
	m.Owner = types.StringValue(view.Owner)
}

func (r *webhookResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan webhookModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	enabled := plan.Enabled.ValueBool()
	request := client.WebhookRequest{URL: plan.URL.ValueString(), Events: stringsOf(ctx, plan.Events, &resp.Diagnostics), Description: optional(plan.Description), Org: optional(plan.Org), Enabled: &enabled}
	if resp.Diagnostics.HasError() {
		return
	}
	var made client.WebhookCreated
	if err := r.client.Do(ctx, client.OpCreateWebhook, nil, request, &made); err != nil {
		failed(&resp.Diagnostics, "create the webhook", err)
		return
	}
	plan.read(ctx, client.Webhook{ID: made.ID, URL: made.URL, Events: made.Events, Description: made.Description, Org: made.Org, Enabled: made.Enabled, Owner: made.Owner}, &resp.Diagnostics)
	plan.Secret = types.StringValue(made.Secret)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *webhookResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state webhookModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.Webhook
	if err := r.client.Do(ctx, client.OpGetWebhook, []string{state.ID.ValueString()}, nil, &view); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the webhook", err)
		return
	}
	state.read(ctx, view, &resp.Diagnostics)
	if state.Secret.IsUnknown() {
		state.Secret = types.StringNull()
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *webhookResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan webhookModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	url, enabled := plan.URL.ValueString(), plan.Enabled.ValueBool()
	// An empty description clears it.
	description := plan.Description.ValueString()
	update := client.WebhookUpdate{URL: &url, Events: stringsOf(ctx, plan.Events, &resp.Diagnostics), Description: &description, Enabled: &enabled}
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.Webhook
	if err := r.client.Do(ctx, client.OpUpdateWebhook, []string{plan.ID.ValueString()}, update, &view); err != nil {
		failed(&resp.Diagnostics, "update the webhook", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *webhookResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state webhookModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteWebhook, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "delete the webhook", err)
	}
}

func (r *webhookResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("secret"), types.StringNull())...)
}

// ---- hangar_gateway --------------------------------------------------------------------------------------

// gatewayResource is hangar_gateway: a preview gateway of the user's (or an org's) registration. It cannot be
// changed, so any change makes a new one, with a new token.
type gatewayResource struct{ configured }

type gatewayModel struct {
	ID         types.String `tfsdk:"id"`
	URL        types.String `tfsdk:"url"`
	HostSuffix types.String `tfsdk:"host_suffix"`
	Org        types.String `tfsdk:"org"`
	Owner      types.String `tfsdk:"owner"`
	Token      types.String `tfsdk:"token"`
	Command    types.String `tfsdk:"command"`
}

func newGatewayResource() resource.Resource { return &gatewayResource{} }

func (r *gatewayResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_gateway"
}

func (r *gatewayResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A preview gateway you run (hangar gateway start) and register here. Any change makes a new registration and token. Import it by id; the token is shown only when it is made.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"url":         schema.StringAttribute{Required: true, Description: "Where the broker reaches the gateway.", PlanModifiers: replaceString},
			"host_suffix": schema.StringAttribute{Optional: true, Description: "The wildcard domain previews get names under.", PlanModifiers: replaceString, Validators: notEmpty},
			"org":         schema.StringAttribute{Optional: true, Description: "Register it for this org.", PlanModifiers: replaceString, Validators: notEmpty},
			"owner":       schema.StringAttribute{Computed: true, PlanModifiers: keepString},
			"token":       schema.StringAttribute{Computed: true, Sensitive: true, Description: "HANGAR_GATEWAY_TOKEN for the gateway. Null after an import.", PlanModifiers: keepString},
			"command":     schema.StringAttribute{Computed: true, Description: "How to start the gateway.", PlanModifiers: keepString},
		},
	}
}

func (m *gatewayModel) read(view client.GatewayView) {
	m.ID = types.StringValue(view.ID)
	m.URL = types.StringValue(view.URL)
	m.HostSuffix = stringOrNull(view.HostSuffix)
	m.Owner = types.StringValue(view.Owner)
}

func (r *gatewayResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan gatewayModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var made client.GatewayCreated
	request := client.GatewayRequest{URL: plan.URL.ValueString(), HostSuffix: optional(plan.HostSuffix), Org: optional(plan.Org)}
	if err := r.client.Do(ctx, client.OpCreateGateway, nil, request, &made); err != nil {
		failed(&resp.Diagnostics, "register the gateway", err)
		return
	}
	plan.read(client.GatewayView{ID: made.ID, URL: made.URL, HostSuffix: made.HostSuffix, Owner: made.Owner})
	plan.Token = types.StringValue(made.Token)
	plan.Command = types.StringValue(made.Command)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *gatewayResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state gatewayModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var list struct {
		Items []client.GatewayView `json:"items"`
	}
	if err := r.client.Do(ctx, client.OpListGateways, nil, nil, &list); err != nil {
		failed(&resp.Diagnostics, "list your gateways", err)
		return
	}
	for _, gateway := range list.Items {
		if gateway.ID == state.ID.ValueString() {
			state.read(gateway)
			// The owner is an org's slug or the user's id (one namespace): an org's when it is not the caller.
			var me client.Me
			if err := r.client.Do(ctx, client.OpMe, nil, nil, &me); err != nil {
				failed(&resp.Diagnostics, "read who you are", err)
				return
			}
			state.Org = types.StringNull()
			if gateway.Owner != me.ID {
				state.Org = types.StringValue(gateway.Owner)
			}
			for _, unknown := range []*types.String{&state.Token, &state.Command} {
				if unknown.IsUnknown() {
					*unknown = types.StringNull()
				}
			}
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *gatewayResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan gatewayModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *gatewayResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state gatewayModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteGateway, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "remove the gateway", err)
	}
}

func (r *gatewayResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
	for _, attribute := range []string{"token", "command"} {
		resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root(attribute), types.StringNull())...)
	}
}
