// terraform-provider-hangar is the hangar/hangar Terraform provider.
package main

import (
	"context"
	"flag"
	"log"

	"github.com/hangar/terraform-provider-hangar/internal/provider"
	"github.com/hashicorp/terraform-plugin-framework/providerserver"
)

// version is set at release with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	var debug bool
	flag.BoolVar(&debug, "debug", false, "run with support for debuggers like delve")
	flag.Parse()
	err := providerserver.Serve(context.Background(), provider.New(version), providerserver.ServeOpts{
		Address: "registry.terraform.io/hangar/hangar",
		Debug:   debug,
	})
	if err != nil {
		log.Fatal(err)
	}
}
