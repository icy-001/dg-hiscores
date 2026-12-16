import { mount } from 'svelte';
import './app.css';
import AdminApp from './components/admin/AdminApp.svelte';

mount(AdminApp, {
  target: document.getElementById('admin-app')!,
});
