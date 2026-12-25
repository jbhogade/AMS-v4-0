from django.urls import path

from . import views

urlpatterns = [
    path("api/auth/login", views.login, name="login"),
    path("api/auth/logout", views.logout, name="logout"),
    path("api/auth/refresh", views.refresh, name="refresh"),
    path("api/auth/me", views.me, name="me"),
    path("api/auth/preferences", views.preferences, name="preferences"),
    path("api/auth/users", views.users, name="users"),
    path("api/auth/users/<str:username>", views.user_detail, name="user_detail"),
    path("api/collections", views.collections_all, name="collections_all"),
    path("api/collection/<str:key>", views.collection, name="collection"),
    path("api/backup", views.backup, name="backup"),
    path("api/errors", views.errors, name="errors"),
    path("api/health", views.health, name="health"),
]
