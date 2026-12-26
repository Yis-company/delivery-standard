package generators

import (
	"context"
	"os"
	"strings"
	"testing"

	pr "github.com/argoproj/argo-cd/v3/applicationset/services/pull_request"
	api "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/stretchr/testify/require"
	"sigs.k8s.io/yaml"
)

// Run inside Argo CD 3.6.7. Only the GitHub service is replaced.
func TestDeliveryPreview(t *testing.T) {
	data, err := os.ReadFile(os.Getenv("APPSET"))
	require.NoError(t, err)
	var app api.ApplicationSet
	require.NoError(t, yaml.Unmarshal(data, &app))
	sha := strings.Repeat("a", 40)
	ready := "r7-" + sha
	for _, tc := range []struct {
		labels []string
		count  int
	}{
		{[]string{"preview"}, 1},
		{[]string{"preview", "r7-" + strings.Repeat("b", 40)}, 1},
		{[]string{"preview", "r8-" + sha}, 1},
		{[]string{"preview", ready}, 2},
	} {
		pulls := &PullRequestGenerator{selectServiceProviderFunc: func(ctx context.Context, _ *api.PullRequestGenerator, _ *api.ApplicationSet) (pr.PullRequestService, error) {
			return pr.NewFakeService(ctx, []*pr.PullRequest{
				{Number: 7, HeadSHA: sha, Branch: "feature", Labels: tc.labels},
				{Number: 8, HeadSHA: sha, Branch: "other", Labels: []string{"preview", "r8-" + sha}},
			}, nil)
		}}
		matrix := NewMatrixGenerator(map[string]Generator{"PullRequest": pulls, "List": NewListGenerator()})
		result, err := matrix.GenerateParams(&app.Spec.Generators[0], &app, nil)
		require.NoError(t, err)
		require.Len(t, result, tc.count)
		require.Equal(t, "8", result[len(result)-1]["number"])
	}
}
