package provider

import (
	"context"
	"encoding/json"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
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

// providerResource is hangar_provider: a Kubernetes or OpenShift namespace of the user's, where their
// environments can run.
type providerResource struct{ configured }

type clusterModel struct {
	ID                    types.String `tfsdk:"id"`
	Name                  types.String `tfsdk:"name"`
	Kind                  types.String `tfsdk:"kind"`
	APIServer             types.String `tfsdk:"api_server"`
	Namespace             types.String `tfsdk:"namespace"`
	CACertificate         types.String `tfsdk:"ca_certificate"`
	InsecureSkipTLSVerify types.Bool   `tfsdk:"insecure_skip_tls_verify"`
	Description           types.String `tfsdk:"description"`
	BundleImage           types.String `tfsdk:"bundle_image"`
	StorageClass          types.String `tfsdk:"storage_class"`
	RuntimeClassName      types.String `tfsdk:"runtime_class_name"`
	Gateway               types.String `tfsdk:"gateway"`
	ImagePullSecrets      types.List   `tfsdk:"image_pull_secrets"`
	Token                 types.String `tfsdk:"token"`
	Kubeconfig            types.String `tfsdk:"kubeconfig"`
	KubeconfigContext     types.String `tfsdk:"kubeconfig_context"`
	ClientCertificate     types.String `tfsdk:"client_certificate"`
	ClientKey             types.String `tfsdk:"client_key"`
	AuthMethod            types.String `tfsdk:"auth_method"`
}

func newProviderResource() resource.Resource { return &providerResource{} }

func (r *providerResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_provider"
}

func (r *providerResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	credential := func(description string) schema.StringAttribute {
		return schema.StringAttribute{
			Optional: true, Sensitive: true, Description: description + " Hangar never returns it, so an import leaves it unset.",
			Validators: []validator.String{stringvalidator.ExactlyOneOf(path.MatchRoot("token"), path.MatchRoot("kubeconfig"), path.MatchRoot("client_certificate"))},
		}
	}
	plain := func(description string) schema.StringAttribute {
		return schema.StringAttribute{Optional: true, Description: description}
	}
	resp.Schema = schema.Schema{
		Description: "A Kubernetes or OpenShift namespace of yours where your environments can run (the broker must allow user providers). Import it by name.",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, Description: "The provider's name.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name": schema.StringAttribute{Required: true, Description: "Its name; changing it makes a new provider.", PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"kind": schema.StringAttribute{
				Required: true, Description: "kubernetes or openshift.",
				Validators: []validator.String{stringvalidator.OneOf("kubernetes", "openshift")},
			},
			"api_server":               plain("The cluster's API server URL. Not needed with a kubeconfig."),
			"namespace":                schema.StringAttribute{Required: true, Description: "The namespace environments run in."},
			"ca_certificate":           plain("PEM of the CA that signed the API server's certificate."),
			"insecure_skip_tls_verify": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false), Description: "Skip checking the API server's certificate, where the broker allows it."},
			"description":              plain("A note for whoever reads the list."),
			"bundle_image":             plain("The bundle image, when it is not the broker's."),
			"storage_class":            plain("The storage class for environments' disks."),
			"runtime_class_name":       plain("The runtime class environments' pods use."),
			"gateway":                  plain("A gateway of yours (hangar_gateway) that previews go through."),
			"image_pull_secrets":       schema.ListAttribute{ElementType: types.StringType, Optional: true, Computed: true, Description: "Secrets in the namespace for pulling images."},
			"token":                    credential("A service account token."),
			"kubeconfig":               credential("A kubeconfig."),
			"kubeconfig_context":       plain("The kubeconfig context to use."),
			"client_certificate":       credential("A client certificate (PEM), with client_key."),
			"client_key":               schema.StringAttribute{Optional: true, Sensitive: true, Description: "The client certificate's key (PEM)."},
			"auth_method":              schema.StringAttribute{Computed: true, Description: "token, kubeconfig or clientCertificate.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

// auth is the credential in the model, as the API takes it; nil when none is set (an import).
func (m *clusterModel) auth() client.ClusterAuth {
	var value map[string]string
	switch {
	case !m.Token.IsNull():
		value = map[string]string{"method": "token", "token": m.Token.ValueString()}
	case !m.Kubeconfig.IsNull():
		value = map[string]string{"method": "kubeconfig", "kubeconfig": m.Kubeconfig.ValueString()}
		if context := optional(m.KubeconfigContext); context != nil {
			value["context"] = *context
		}
	case !m.ClientCertificate.IsNull():
		value = map[string]string{"method": "clientCertificate", "certificate": m.ClientCertificate.ValueString(), "key": m.ClientKey.ValueString()}
	default:
		return nil
	}
	encoded, _ := json.Marshal(value)
	return encoded
}

func (m *clusterModel) update(ctx context.Context, diags *diag.Diagnostics) client.ProviderUpdate {
	insecure := m.InsecureSkipTLSVerify.ValueBool()
	return client.ProviderUpdate{
		Kind:                  m.Kind.ValueString(),
		ApiServer:             optional(m.APIServer),
		Namespace:             m.Namespace.ValueString(),
		CaCertificate:         optional(m.CACertificate),
		InsecureSkipTlsVerify: &insecure,
		Description:           optional(m.Description),
		BundleImage:           optional(m.BundleImage),
		StorageClass:          optional(m.StorageClass),
		RuntimeClassName:      optional(m.RuntimeClassName),
		Gateway:               optional(m.Gateway),
		ImagePullSecrets:      stringsOf(ctx, m.ImagePullSecrets, diags),
	}
}

func (m *clusterModel) read(ctx context.Context, view client.ProviderView, diags *diag.Diagnostics) {
	m.ID = types.StringValue(view.Name)
	m.Name = types.StringValue(view.Name)
	var kind string
	if json.Unmarshal(view.Kind, &kind) == nil {
		m.Kind = types.StringValue(kind)
	}
	m.APIServer = stringOrNull(view.ApiServer)
	m.Namespace = stringOrNull(view.Namespace)
	m.CACertificate = stringOrNull(view.CaCertificate)
	m.InsecureSkipTLSVerify = types.BoolValue(view.InsecureSkipTlsVerify)
	m.Description = stringOrNull(view.Description)
	m.BundleImage = stringOrNull(view.BundleImage)
	m.StorageClass = stringOrNull(view.StorageClass)
	m.RuntimeClassName = stringOrNull(view.RuntimeClassName)
	m.Gateway = stringOrNull(view.Gateway)
	secrets := view.ImagePullSecrets
	if secrets == nil {
		secrets = []string{}
	}
	list, d := types.ListValueFrom(ctx, types.StringType, secrets)
	diags.Append(d...)
	m.ImagePullSecrets = list
	m.AuthMethod = stringOrNull(view.AuthMethod)
}

func (r *providerResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan clusterModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	update := plan.update(ctx, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	input := client.ProviderInput{
		Name: plan.Name.ValueString(), Kind: update.Kind, Auth: plan.auth(), ApiServer: update.ApiServer, Namespace: update.Namespace,
		CaCertificate: update.CaCertificate, InsecureSkipTlsVerify: update.InsecureSkipTlsVerify, Description: update.Description,
		BundleImage: update.BundleImage, StorageClass: update.StorageClass, RuntimeClassName: update.RuntimeClassName,
		Gateway: update.Gateway, ImagePullSecrets: update.ImagePullSecrets,
	}
	var view client.ProviderView
	if err := r.client.Do(ctx, client.OpCreateProvider, nil, input, &view); err != nil {
		failed(&resp.Diagnostics, "add the provider", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *providerResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state clusterModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.ProviderView
	if err := r.client.Do(ctx, client.OpGetProvider, []string{state.ID.ValueString()}, nil, &view); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the provider", err)
		return
	}
	if view.Scope != "user" {
		resp.Diagnostics.AddError("Not your provider", view.Name+" is shared by the broker's operator; only providers you added can be managed here.")
		return
	}
	state.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *providerResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state clusterModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	update := plan.update(ctx, &resp.Diagnostics)
	if update.ImagePullSecrets == nil {
		update.ImagePullSecrets = []string{}
	}
	if resp.Diagnostics.HasError() {
		return
	}
	// The credential goes only when it changed: the broker keeps the one it has otherwise.
	if auth := plan.auth(); auth != nil && string(auth) != string(state.auth()) {
		update.Auth = &auth
	}
	var view client.ProviderView
	if err := r.client.Do(ctx, client.OpUpdateProvider, []string{plan.ID.ValueString()}, update, &view); err != nil {
		failed(&resp.Diagnostics, "update the provider", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *providerResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state clusterModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteProvider, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "remove the provider", err)
	}
}

func (r *providerResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
